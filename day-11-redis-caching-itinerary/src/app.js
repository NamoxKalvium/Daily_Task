import http from 'node:http';

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    const err = new Error('Invalid JSON body');
    err.statusCode = 400;
    throw err;
  }
}

export function createApp({ repository, cache }) {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const path = url.pathname;
      const method = req.method;

      if (method === 'GET' && path === '/health') {
        return sendJson(res, 200, { status: 'ok', metrics: cache.metrics });
      }

      // Read-heavy endpoint: GET /api/trips/:tripId/itinerary
      const itineraryMatch = path.match(/^\/api\/trips\/([^/]+)\/itinerary$/);
      if (method === 'GET' && itineraryMatch) {
        const tripId = decodeURIComponent(itineraryMatch[1]);
        const { data, cacheStatus, cacheKey } = await cache.getOrLoad(tripId, () =>
          repository.getFullItinerary(tripId)
        );
        if (!data) {
          return sendJson(res, 404, { error: 'Trip not found' }, {
            'X-Cache': cacheStatus,
            'X-Cache-Key': cacheKey,
          });
        }
        return sendJson(res, 200, data, {
          'X-Cache': cacheStatus,
          'X-Cache-Key': cacheKey,
        });
      }

      // PATCH /api/trips/:tripId
      const tripMatch = path.match(/^\/api\/trips\/([^/]+)$/);
      if (method === 'PATCH' && tripMatch) {
        const tripId = decodeURIComponent(tripMatch[1]);
        const body = await readJsonBody(req);
        const updated = await repository.updateTrip(tripId, body);
        if (!updated) return sendJson(res, 404, { error: 'Trip not found' });
        await cache.invalidate(tripId);
        return sendJson(res, 200, updated);
      }

      // POST /api/trips/:tripId/activities
      const activitiesMatch = path.match(/^\/api\/trips\/([^/]+)\/activities$/);
      if (method === 'POST' && activitiesMatch) {
        const tripId = decodeURIComponent(activitiesMatch[1]);
        const body = await readJsonBody(req);
        if (typeof body.day !== 'number' || !body.time || !body.title) {
          return sendJson(res, 400, { error: 'day (number), time, and title are required' });
        }
        const created = await repository.addActivity(tripId, body);
        if (!created) return sendJson(res, 404, { error: 'Trip not found' });
        await cache.invalidate(tripId);
        return sendJson(res, 201, created);
      }

      // PATCH or DELETE /api/trips/:tripId/activities/:activityId
      const activityItemMatch = path.match(/^\/api\/trips\/([^/]+)\/activities\/([^/]+)$/);
      if (activityItemMatch && method === 'PATCH') {
        const tripId = decodeURIComponent(activityItemMatch[1]);
        const activityId = decodeURIComponent(activityItemMatch[2]);
        const body = await readJsonBody(req);
        const updated = await repository.updateActivity(tripId, activityId, body);
        if (!updated) return sendJson(res, 404, { error: 'Activity not found' });
        await cache.invalidate(tripId);
        return sendJson(res, 200, updated);
      }

      if (activityItemMatch && method === 'DELETE') {
        const tripId = decodeURIComponent(activityItemMatch[1]);
        const activityId = decodeURIComponent(activityItemMatch[2]);
        const deleted = await repository.deleteActivity(tripId, activityId);
        if (!deleted) return sendJson(res, 404, { error: 'Activity not found' });
        await cache.invalidate(tripId);
        return sendJson(res, 200, { deleted: true });
      }

      // POST /api/trips/:tripId/collaborators
      const collabMatch = path.match(/^\/api\/trips\/([^/]+)\/collaborators$/);
      if (method === 'POST' && collabMatch) {
        const tripId = decodeURIComponent(collabMatch[1]);
        const body = await readJsonBody(req);
        if (!body.userId || !body.name) {
          return sendJson(res, 400, { error: 'userId and name are required' });
        }
        const record = await repository.upsertCollaborator(tripId, body);
        if (!record) return sendJson(res, 404, { error: 'Trip not found' });
        await cache.invalidate(tripId);
        return sendJson(res, 200, record);
      }

      // DELETE /api/trips/:tripId/collaborators/:userId
      const collabItemMatch = path.match(/^\/api\/trips\/([^/]+)\/collaborators\/([^/]+)$/);
      if (method === 'DELETE' && collabItemMatch) {
        const tripId = decodeURIComponent(collabItemMatch[1]);
        const userId = decodeURIComponent(collabItemMatch[2]);
        const removed = await repository.removeCollaborator(tripId, userId);
        if (!removed) return sendJson(res, 404, { error: 'Collaborator not found' });
        await cache.invalidate(tripId);
        return sendJson(res, 200, { removed: true });
      }

      return sendJson(res, 404, { error: 'Route not found' });
    } catch (err) {
      const status = err.statusCode || 500;
      return sendJson(res, status, { error: err.message || 'Internal Server Error' });
    }
  });
}
