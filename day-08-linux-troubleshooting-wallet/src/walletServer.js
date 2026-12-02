import http from 'node:http';
import { randomUUID } from 'node:crypto';

const PORT = Number(process.env.PORT || 4008);
const HOST = process.env.HOST || '0.0.0.0';

let balanceCents = 150_000;
const ledger = [];
const idempotencyCache = new Map();

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/api/v1/health') {
    return sendJson(res, 200, {
      status: 'ok',
      service: 'digital-wallet-simulator',
      pid: process.pid,
      port: PORT,
    });
  }

  if (req.method === 'GET' && req.url === '/api/v1/wallet/ledger') {
    return sendJson(res, 200, {
      balanceCents,
      count: ledger.length,
      transactions: ledger,
    });
  }

  if (req.method === 'POST' && req.url === '/api/v1/wallet/payments') {
    const idempotencyKey = req.headers['idempotency-key'];
    if (!idempotencyKey || typeof idempotencyKey !== 'string') {
      return sendJson(res, 400, {
        error: { code: 'MISSING_IDEMPOTENCY_KEY', message: 'Idempotency-Key header is required.' },
      });
    }

    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      try {
        const body = JSON.parse(raw || '{}');
        const { recipient, amountCents } = body;
        if (typeof recipient !== 'string' || !Number.isInteger(amountCents) || amountCents <= 0) {
          return sendJson(res, 400, {
            error: { code: 'VALIDATION_ERROR', message: 'recipient and positive integer amountCents required.' },
          });
        }

        const fingerprint = `${recipient}::${amountCents}`;
        const cached = idempotencyCache.get(idempotencyKey);
        if (cached) {
          if (cached.fingerprint !== fingerprint) {
            return sendJson(res, 422, {
              error: { code: 'IDEMPOTENCY_CONFLICT', message: 'Idempotency-Key reused with different payload.' },
            });
          }
          return sendJson(res, 200, {
            outcome: 'idempotent_replay',
            balanceCents,
            transaction: cached.transaction,
          });
        }

        if (amountCents > balanceCents) {
          return sendJson(res, 402, {
            error: { code: 'INSUFFICIENT_FUNDS', message: 'Insufficient balance.' },
          });
        }

        balanceCents -= amountCents;
        const transaction = {
          id: `tx_${randomUUID().slice(0, 8)}`,
          recipient,
          amountCents,
          idempotencyKey,
          createdAt: new Date().toISOString(),
        };
        ledger.unshift(transaction);
        idempotencyCache.set(idempotencyKey, { fingerprint, transaction });

        return sendJson(res, 201, {
          outcome: 'created',
          balanceCents,
          transaction,
        });
      } catch {
        return sendJson(res, 400, {
          error: { code: 'INVALID_JSON', message: 'Malformed JSON body.' },
        });
      }
    });
    return;
  }

  return sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Route not found.' } });
});

server.on('error', (err) => {
  console.error(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level: 'error',
      code: err.code,
      message: err.message,
      port: PORT,
    })
  );
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level: 'info',
      event: 'wallet_service_started',
      pid: process.pid,
      port: PORT,
    })
  );
});
