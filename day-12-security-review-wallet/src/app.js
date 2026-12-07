import http from 'node:http';
import { verifyToken } from './auth.js';
import { HttpError } from './walletService.js';

const WALLET_ID_RE = /^[a-zA-Z0-9_-]{3,40}$/;
const IDEMPOTENCY_KEY_RE = /^[a-zA-Z0-9_-]{8,64}$/;
const UNSAFE_MEMO_RE = /<|>|\$\{|__proto__|constructor|prototype/i;
const MAX_BODY_BYTES = 16 * 1024;

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

/**
 * Redacts authorization tokens and secrets before logging.
 */
export function redactLogMetadata(meta) {
  const safe = { ...meta };
  if (safe.authorization) safe.authorization = '[REDACTED]';
  if (safe.token) safe.token = '[REDACTED]';
  if (safe.secret) safe.secret = '[REDACTED]';
  return safe;
}

async function readSafeJsonBody(req) {
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    totalBytes += chunk.length;
    if (totalBytes > MAX_BODY_BYTES) {
      throw new HttpError(413, 'Request payload too large');
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return Object.create(null);

  // Reject prototype-pollution keys explicitly before/after parsing
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'Invalid JSON payload');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'JSON body must be an object');
  }
  for (const dangerousKey of ['__proto__', 'constructor', 'prototype']) {
    if (Object.prototype.hasOwnProperty.call(parsed, dangerousKey)) {
      throw new HttpError(400, 'Disallowed key in JSON payload');
    }
  }
  return parsed;
}

function validatePaymentInput(body, idempotencyKey) {
  if (!idempotencyKey || !IDEMPOTENCY_KEY_RE.test(idempotencyKey)) {
    throw new HttpError(
      400,
      'Idempotency-Key header is required (8-64 alphanumeric, _, or - chars)'
    );
  }
  if (typeof body.toWalletId !== 'string' || !WALLET_ID_RE.test(body.toWalletId)) {
    throw new HttpError(400, 'Invalid toWalletId');
  }
  if (
    typeof body.amountCents !== 'number' ||
    !Number.isSafeInteger(body.amountCents) ||
    body.amountCents <= 0 ||
    body.amountCents > 100_000_000
  ) {
    throw new HttpError(400, 'amountCents must be a positive integer <= 100000000');
  }

  let memo = '';
  if (body.memo !== undefined) {
    if (typeof body.memo !== 'string' || body.memo.length > 140 || UNSAFE_MEMO_RE.test(body.memo)) {
      throw new HttpError(400, 'Invalid or unsafe memo');
    }
    memo = body.memo.trim();
  }

  return {
    toWalletId: body.toWalletId,
    amountCents: body.amountCents,
    memo,
    idempotencyKey,
  };
}

export function createApp({ walletService, authSecret, logger = () => {} }) {
  if (!authSecret || authSecret.length < 16) {
    throw new Error('authSecret (WALLET_AUTH_SECRET) must be configured and >= 16 chars');
  }

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const path = url.pathname;
      const method = req.method;

      if (method === 'GET' && path === '/health') {
        return sendJson(res, 200, { status: 'ok' });
      }

      // Authenticate bearer token for all /api/* routes
      const authHeader = req.headers.authorization || '';
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      const claims = verifyToken(token, authSecret);
      if (!claims) {
        logger(redactLogMetadata({ event: 'auth_failed', path, authorization: authHeader }));
        return sendJson(res, 401, { error: 'Unauthorized' });
      }

      // GET /api/wallets/:walletId/ledger
      const ledgerMatch = path.match(/^\/api\/wallets\/([^/]+)\/ledger$/);
      if (method === 'GET' && ledgerMatch) {
        const walletId = decodeURIComponent(ledgerMatch[1]);
        if (!WALLET_ID_RE.test(walletId)) {
          return sendJson(res, 400, { error: 'Invalid walletId format' });
        }
        // Broken Access Control mitigation: enforce ownership from verified token
        if (claims.walletId !== walletId) {
          return sendJson(res, 403, { error: 'Forbidden: cannot access another user wallet' });
        }

        const search = url.searchParams.get('q') || '';
        if (search.length > 64) {
          return sendJson(res, 400, { error: 'Search query too long' });
        }
        const data = walletService.getLedger(walletId, { search });
        return sendJson(res, 200, data);
      }

      // POST /api/payments
      if (method === 'POST' && path === '/api/payments') {
        const body = await readSafeJsonBody(req);

        // Broken Access Control mitigation: reject attempts to spoof fromWalletId
        if (body.fromWalletId !== undefined && body.fromWalletId !== claims.walletId) {
          return sendJson(res, 403, {
            error: 'Forbidden: fromWalletId must match authenticated wallet',
          });
        }

        const idempotencyKey = req.headers['idempotency-key'];
        const validated = validatePaymentInput(body, idempotencyKey);

        const result = await walletService.executeIdempotentPayment({
          callerWalletId: claims.walletId,
          ...validated,
        });

        return sendJson(res, result.replayed ? 200 : 201, result, {
          'X-Idempotent-Replay': String(result.replayed),
        });
      }

      return sendJson(res, 404, { error: 'Route not found' });
    } catch (err) {
      if (err instanceof HttpError) {
        return sendJson(res, err.statusCode, { error: err.message });
      }
      // Sensitive-data exposure mitigation: never return raw stack traces or internal errors
      logger({ event: 'internal_error', message: err.message });
      return sendJson(res, 500, { error: 'Internal Server Error' });
    }
  });
}
