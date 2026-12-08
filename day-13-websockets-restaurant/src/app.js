import http from 'node:http';
import { assertAuthSecret, extractTokenFromRequest, verifyToken } from './auth.js';
import { DomainError, ReservationStore } from './reservationStore.js';
import { RealtimeHub } from './realtimeHub.js';
import { WebSocketServer } from './wsServer.js';

function sendJson(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(payload);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > 64 * 1024) {
        reject(new DomainError(413, 'PAYLOAD_TOO_LARGE', 'Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new DomainError(400, 'INVALID_JSON', 'Body must be a JSON object'));
          return;
        }
        resolve(parsed);
      } catch {
        reject(new DomainError(400, 'INVALID_JSON', 'Malformed JSON body'));
      }
    });
    req.on('error', (err) => reject(err));
  });
}

function authenticateHttp(req, authSecret, nowProvider) {
  const token = extractTokenFromRequest(req);
  if (!token) {
    throw new DomainError(401, 'UNAUTHORIZED', 'Missing Bearer token');
  }
  const result = verifyToken(token, authSecret, {
    nowSeconds: Math.floor(nowProvider() / 1000)
  });
  if (!result.valid) {
    throw new DomainError(401, result.reason, 'Invalid or expired Bearer token');
  }
  return result.claims;
}

export function createReservationApp({
  authSecret,
  nowProvider = () => Date.now(),
  heartbeatIntervalMs = 15000,
  replayBufferSize = 100
} = {}) {
  assertAuthSecret(authSecret);

  const store = new ReservationStore({ nowProvider });
  const hub = new RealtimeHub({ store, replayBufferSize, nowProvider });
  const wss = new WebSocketServer({
    path: '/ws',
    heartbeatIntervalMs,
    authenticate: (req) => {
      const token = extractTokenFromRequest(req);
      if (!token) {
        return { ok: false, status: 401, message: 'Unauthorized' };
      }
      const res = verifyToken(token, authSecret, {
        nowSeconds: Math.floor(nowProvider() / 1000)
      });
      if (!res.valid) {
        return { ok: false, status: 401, message: res.reason };
      }
      return {
        ok: true,
        context: { userId: res.claims.sub, role: res.claims.role }
      };
    }
  });

  wss.on('connection', (conn) => hub.attachConnection(conn));

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      const { pathname, searchParams } = url;

      if (req.method === 'GET' && pathname === '/health') {
        sendJson(res, 200, { status: 'ok', wsConnections: wss.connections.size });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/v1/availability') {
        const date = searchParams.get('date');
        const rawParty = searchParams.get('partySize');
        const partySize = rawParty !== null ? Number(rawParty) : undefined;
        const availability = store.getAvailability({ date, partySize });
        sendJson(res, 200, availability);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/v1/reservations') {
        const claims = authenticateHttp(req, authSecret, nowProvider);
        const body = await readJsonBody(req);
        const idempotencyKey = req.headers['idempotency-key'];
        const { reservation, replayed } = store.createReservation({
          userId: claims.sub,
          guestName: body.guestName,
          date: body.date,
          slot: body.slot,
          partySize: body.partySize,
          idempotencyKey: typeof idempotencyKey === 'string' ? idempotencyKey : undefined
        });

        sendJson(
          res,
          replayed ? 200 : 201,
          { reservation },
          replayed ? { 'X-Idempotent-Replay': 'true' } : {}
        );
        return;
      }

      const deleteMatch = pathname.match(/^\/api\/v1\/reservations\/([a-zA-Z0-9_-]+)$/);
      if (req.method === 'DELETE' && deleteMatch) {
        const claims = authenticateHttp(req, authSecret, nowProvider);
        const reservationId = deleteMatch[1];
        const simNowHeader = req.headers['x-simulated-now'];
        const nowMs = simNowHeader ? Date.parse(String(simNowHeader)) : nowProvider();
        if (Number.isNaN(nowMs)) {
          throw new DomainError(400, 'INVALID_SIMULATED_NOW', 'X-Simulated-Now must be a valid ISO timestamp');
        }
        const reservation = store.cancelReservation({
          reservationId,
          actorUserId: claims.sub,
          actorRole: claims.role,
          nowMs
        });
        sendJson(res, 200, { reservation });
        return;
      }

      sendJson(res, 404, { error: 'NOT_FOUND', message: 'Route not found' });
    } catch (err) {
      if (err instanceof DomainError) {
        sendJson(res, err.status, {
          error: err.code,
          message: err.message,
          ...(err.details ? { details: err.details } : {})
        });
        return;
      }
      sendJson(res, 500, { error: 'INTERNAL_ERROR', message: 'Unexpected server error' });
    }
  });

  wss.attach(server);

  return {
    server,
    store,
    hub,
    wss,
    close: () =>
      new Promise((resolve) => {
        wss.closeAll();
        server.close(() => resolve());
      })
  };
}
