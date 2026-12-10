import { Readable } from 'node:stream';
import http from 'node:http';

function sendJson(res, statusCode, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

async function readJsonBody(req) {
  if (req.parsedBody !== undefined) {
    return req.parsedBody;
  }
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    const err = new Error('Invalid JSON payload');
    err.statusCode = 400;
    throw err;
  }
}

/**
 * Stateless Trip & Itinerary API request handler.
 * Can be horizontally scaled behind a Load Balancer; all shared state lives in
 * Primary DB (TripStore), Redis Cache (ItineraryCache), and Async Queue (NotificationQueue).
 */
export function createHandler({ store, cache, queue, instanceId = 'api-1' }) {
  return async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;
    const baseHeaders = { 'X-Instance-Id': instanceId };

    try {
      if (req.method === 'GET' && path === '/health') {
        return sendJson(
          res,
          200,
          {
            status: 'ok',
            instanceId,
            cacheAvailable: cache.available,
            pendingEvents: queue.pending.length,
          },
          baseHeaders
        );
      }

      const itineraryMatch = path.match(/^\/api\/trips\/([^/]+)\/itinerary$/);
      if (req.method === 'GET' && itineraryMatch) {
        const tripId = decodeURIComponent(itineraryMatch[1]);
        const { value, cacheStatus } = await cache.getOrLoad(tripId, () =>
          store.getItinerary(tripId)
        );
        if (!value) {
          return sendJson(
            res,
            404,
            { error: 'Trip not found' },
            { ...baseHeaders, 'X-Cache': cacheStatus }
          );
        }
        return sendJson(res, 200, value, {
          ...baseHeaders,
          'X-Cache': cacheStatus,
          ETag: `"v${value.version}"`,
        });
      }

      const activitiesMatch = path.match(/^\/api\/trips\/([^/]+)\/activities$/);
      if (req.method === 'POST' && activitiesMatch) {
        const tripId = decodeURIComponent(activitiesMatch[1]);
        const body = await readJsonBody(req);
        const actorId = req.headers['x-user-id'] ?? body.actorId;
        const ifMatch = req.headers['if-match'];
        const expectedVersion =
          ifMatch !== undefined
            ? Number(String(ifMatch).replaceAll('"', '').replace(/^v/, ''))
            : body.expectedVersion;

        if (!actorId || !body.title) {
          return sendJson(
            res,
            400,
            { error: 'x-user-id (or actorId) and title are required' },
            baseHeaders
          );
        }

        const result = await store.addActivity(tripId, {
          actorId,
          expectedVersion,
          dayIndex: body.dayIndex ?? 1,
          title: body.title,
          costUsd: body.costUsd ?? 0,
        });

        await cache.invalidate(tripId);
        queue.enqueue(result.event);

        return sendJson(
          res,
          201,
          {
            activity: result.activity,
            version: result.version,
            eventId: result.event.eventId,
          },
          { ...baseHeaders, ETag: `"v${result.version}"` }
        );
      }

      const collabMatch = path.match(/^\/api\/trips\/([^/]+)\/collaborators$/);
      if (req.method === 'POST' && collabMatch) {
        const tripId = decodeURIComponent(collabMatch[1]);
        const body = await readJsonBody(req);
        const actorId = req.headers['x-user-id'] ?? body.actorId;
        const expectedVersion = body.expectedVersion;

        if (!actorId || !body.targetUserId) {
          return sendJson(
            res,
            400,
            { error: 'x-user-id (or actorId) and targetUserId are required' },
            baseHeaders
          );
        }

        const result = await store.addCollaborator(tripId, {
          actorId,
          expectedVersion,
          targetUserId: body.targetUserId,
          role: body.role ?? 'editor',
        });

        await cache.invalidate(tripId);
        queue.enqueue(result.event);

        return sendJson(res, 201, result, {
          ...baseHeaders,
          ETag: `"v${result.version}"`,
        });
      }

      return sendJson(res, 404, { error: 'Route not found' }, baseHeaders);
    } catch (err) {
      const status = err.statusCode ?? 500;
      const body = { error: err.message };
      if (err.currentVersion !== undefined) {
        body.currentVersion = err.currentVersion;
      }
      return sendJson(res, status, body, baseHeaders);
    }
  };
}

export function createApp(deps) {
  return http.createServer(createHandler(deps));
}

/**
 * In-process request dispatcher for tests/simulations without binding TCP ports.
 */
export async function invokeHandler(handler, { method = 'GET', path = '/', headers = {}, body } = {}) {
  const payload = body !== undefined ? JSON.stringify(body) : '';
  const req = Readable.from(payload ? [Buffer.from(payload, 'utf8')] : []);
  req.method = method;
  req.url = path;
  req.headers = Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])
  );

  let statusCode = 500;
  const responseHeaders = new Map();
  let responseBody = '';

  await new Promise((resolve) => {
    const res = {
      writeHead(code, hdrs = {}) {
        statusCode = code;
        for (const [k, v] of Object.entries(hdrs)) {
          responseHeaders.set(k.toLowerCase(), String(v));
        }
      },
      end(chunk = '') {
        responseBody = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
        resolve();
      },
    };
    handler(req, res);
  });

  return {
    status: statusCode,
    headers: {
      get: (name) => responseHeaders.get(name.toLowerCase()) ?? null,
    },
    json: async () => (responseBody ? JSON.parse(responseBody) : null),
  };
}
