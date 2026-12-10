import assert from 'node:assert/strict';
import test from 'node:test';
import { createHandler, invokeHandler } from '../src/app.js';
import { ItineraryCache } from '../src/cache/itineraryCache.js';
import { TripStore } from '../src/db/tripStore.js';
import { NotificationQueue } from '../src/queue/notificationQueue.js';

function setupSystem({ providerFn } = {}) {
  const store = new TripStore({ simulatedReadLatencyMs: 5, simulatedWriteLatencyMs: 5 });
  store.seedTrip({
    tripId: 'trip_kyoto_2026',
    title: 'Kyoto Autumn Itinerary',
    ownerId: 'user_alice',
    collaborators: { user_bob: 'editor', user_carol: 'viewer' },
    activities: [
      { dayIndex: 1, title: 'Fushimi Inari Sunrise Walk', costUsd: 0 },
      { dayIndex: 1, title: 'Nishiki Market Lunch', costUsd: 35 },
    ],
  });
  const cache = new ItineraryCache();
  const queue = new NotificationQueue({ maxRetries: 2, providerFn });
  return { store, cache, queue };
}

test('Day 15 – System design for collaborative travel itinerary planner', async (t) => {
  await t.test('serves cache-aside reads (MISS -> HIT) and actively invalidates on write', async () => {
    const { store, cache, queue } = setupSystem();
    const api = createHandler({ store, cache, queue, instanceId: 'api-1' });

    const r1 = await invokeHandler(api, { path: '/api/trips/trip_kyoto_2026/itinerary' });
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('x-cache'), 'MISS');
    assert.equal(r1.headers.get('etag'), '"v1"');
    const d1 = await r1.json();
    assert.equal(d1.activities.length, 2);
    assert.equal(store.metrics.readQueries, 1);

    const r2 = await invokeHandler(api, { path: '/api/trips/trip_kyoto_2026/itinerary' });
    assert.equal(r2.status, 200);
    assert.equal(r2.headers.get('x-cache'), 'HIT');
    assert.equal(store.metrics.readQueries, 1, 'cache hit must not query primary DB');

    const w1 = await invokeHandler(api, {
      method: 'POST',
      path: '/api/trips/trip_kyoto_2026/activities',
      headers: { 'x-user-id': 'user_bob', 'if-match': '"v1"' },
      body: { dayIndex: 2, title: 'Arashiyama Bamboo Grove', costUsd: 15 },
    });
    assert.equal(w1.status, 201);
    assert.equal(w1.headers.get('etag'), '"v2"');

    const r3 = await invokeHandler(api, { path: '/api/trips/trip_kyoto_2026/itinerary' });
    assert.equal(r3.status, 200);
    assert.equal(r3.headers.get('x-cache'), 'MISS');
    const d3 = await r3.json();
    assert.equal(d3.version, 2);
    assert.equal(d3.activities.length, 3);
    assert.equal(d3.totalCostUsd, 50);
  });

  await t.test('enforces optimistic concurrency control (409 Conflict) and RBAC (403 Forbidden)', async () => {
    const { store, cache, queue } = setupSystem();
    const api = createHandler({ store, cache, queue, instanceId: 'api-1' });

    const aliceWrite = await invokeHandler(api, {
      method: 'POST',
      path: '/api/trips/trip_kyoto_2026/activities',
      headers: { 'x-user-id': 'user_alice', 'if-match': '"v1"' },
      body: { dayIndex: 1, title: 'Kiyomizu-dera Sunset', costUsd: 10 },
    });
    assert.equal(aliceWrite.status, 201);

    // Bob still holds stale version v1
    const bobStaleWrite = await invokeHandler(api, {
      method: 'POST',
      path: '/api/trips/trip_kyoto_2026/activities',
      headers: { 'x-user-id': 'user_bob', 'if-match': '"v1"' },
      body: { dayIndex: 1, title: 'Gion Tea House', costUsd: 40 },
    });
    assert.equal(bobStaleWrite.status, 409);
    const conflictBody = await bobStaleWrite.json();
    assert.equal(conflictBody.currentVersion, 2);

    // Viewer cannot mutate itinerary
    const carolWrite = await invokeHandler(api, {
      method: 'POST',
      path: '/api/trips/trip_kyoto_2026/activities',
      headers: { 'x-user-id': 'user_carol', 'if-match': '"v2"' },
      body: { dayIndex: 1, title: 'Unauthorized Edit', costUsd: 0 },
    });
    assert.equal(carolWrite.status, 403);
  });

  await t.test('cache failure boundary: fails open (X-Cache: BYPASS) when Redis is unavailable', async () => {
    const { store, cache, queue } = setupSystem();
    const api = createHandler({ store, cache, queue, instanceId: 'api-1' });

    cache.setAvailable(false);
    const res = await invokeHandler(api, { path: '/api/trips/trip_kyoto_2026/itinerary' });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-cache'), 'BYPASS');
    const body = await res.json();
    assert.equal(body.id, 'trip_kyoto_2026');
  });

  await t.test('queue failure boundary: trip save succeeds even when notification provider is down (moves to DLQ)', async () => {
    const { store, cache, queue } = setupSystem({
      providerFn: async () => {
        throw new Error('SMTP/Push gateway timeout');
      },
    });
    const api = createHandler({ store, cache, queue, instanceId: 'api-1' });

    const res = await invokeHandler(api, {
      method: 'POST',
      path: '/api/trips/trip_kyoto_2026/activities',
      headers: { 'x-user-id': 'user_alice', 'if-match': '"v1"' },
      body: { dayIndex: 2, title: 'Philosopher Path Walk', costUsd: 0 },
    });
    assert.equal(res.status, 201);
    assert.equal(queue.pending.length, 1);

    const summary = await queue.drain();
    assert.equal(summary.delivered, 0);
    assert.equal(summary.dlq, 1);
    assert.equal(queue.dlq[0].attempts, 3);
  });

  await t.test('horizontal scaling: multiple stateless API instances share DB, cache, and queue consistently', async () => {
    const { store, cache, queue } = setupSystem();
    const api1 = createHandler({ store, cache, queue, instanceId: 'api-1' });
    const api2 = createHandler({ store, cache, queue, instanceId: 'api-2' });

    // Read via api-1 (populates shared cache)
    const r1 = await invokeHandler(api1, { path: '/api/trips/trip_kyoto_2026/itinerary' });
    assert.equal(r1.headers.get('x-instance-id'), 'api-1');
    assert.equal(r1.headers.get('x-cache'), 'MISS');

    // Read via api-2 (hits shared cache)
    const r2 = await invokeHandler(api2, { path: '/api/trips/trip_kyoto_2026/itinerary' });
    assert.equal(r2.headers.get('x-instance-id'), 'api-2');
    assert.equal(r2.headers.get('x-cache'), 'HIT');

    // Write via api-2 (invalidates shared cache & enqueues event)
    const w2 = await invokeHandler(api2, {
      method: 'POST',
      path: '/api/trips/trip_kyoto_2026/collaborators',
      headers: { 'x-user-id': 'user_alice' },
      body: { expectedVersion: 1, targetUserId: 'user_dave', role: 'editor' },
    });
    assert.equal(w2.status, 201);

    // Read via api-1 sees updated version v2
    const r3 = await invokeHandler(api1, { path: '/api/trips/trip_kyoto_2026/itinerary' });
    assert.equal(r3.headers.get('x-cache'), 'MISS');
    const d3 = await r3.json();
    assert.equal(d3.version, 2);
    assert.ok(d3.collaborators.some((c) => c.userId === 'user_dave'));
  });
});
