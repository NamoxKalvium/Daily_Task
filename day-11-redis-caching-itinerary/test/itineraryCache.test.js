import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { InMemoryRedisClient } from '../src/cache/redisClient.js';
import { ItineraryCache } from '../src/cache/itineraryCache.js';
import { TripRepository } from '../src/db/tripRepository.js';
import { createApp } from '../src/app.js';

async function startTestServer({ simulatedLatencyMs = 0 } = {}) {
  const redis = new InMemoryRedisClient();
  const cache = new ItineraryCache(redis);
  const repository = new TripRepository({ simulatedLatencyMs });

  repository.seedTrip(
    {
      id: 'trip_kyoto_2026',
      title: 'Autumn in Kyoto',
      destination: 'Kyoto, Japan',
      startDate: '2026-11-10',
      endDate: '2026-11-14',
    },
    [
      { id: 'act_1', day: 1, time: '09:00', title: 'Fushimi Inari', estimatedCostUsd: 0 },
      { id: 'act_2', day: 1, time: '13:00', title: 'Nishiki Market', estimatedCostUsd: 35 },
    ],
    [{ userId: 'usr_1', name: 'Namo', role: 'owner' }]
  );

  const server = createApp({ repository, cache });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  return { server, baseUrl, redis, cache, repository };
}

describe('Day 11 – Redis caching for Travel Itinerary Planner', () => {
  let ctx;

  beforeEach(async () => {
    ctx = await startTestServer();
  });

  afterEach(async () => {
    await new Promise((resolve) => ctx.server.close(resolve));
  });

  it('caches GET /api/trips/:tripId/itinerary on miss with key itinerary:v1:trip:{id} and ~300s TTL, then serves hits with 0 DB queries', async () => {
    // 1. First read: Cache MISS -> hits DB once and populates Redis
    const res1 = await fetch(`${ctx.baseUrl}/api/trips/trip_kyoto_2026/itinerary`);
    assert.equal(res1.status, 200);
    assert.equal(res1.headers.get('x-cache'), 'MISS');
    assert.equal(res1.headers.get('x-cache-key'), 'itinerary:v1:trip:trip_kyoto_2026');
    const body1 = await res1.json();
    assert.equal(body1.trip.title, 'Autumn in Kyoto');
    assert.equal(body1.summary.totalActivities, 2);
    assert.equal(ctx.repository.queryCount, 1);

    const ttl = await ctx.redis.ttl('itinerary:v1:trip:trip_kyoto_2026');
    assert.ok(ttl >= 300 && ttl <= 330, `Expected TTL in [300, 330], got ${ttl}`);

    // 2. Subsequent reads: Cache HIT -> 0 additional DB queries
    for (let i = 0; i < 5; i += 1) {
      const res = await fetch(`${ctx.baseUrl}/api/trips/trip_kyoto_2026/itinerary`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-cache'), 'HIT');
      const body = await res.json();
      assert.deepEqual(body, body1);
    }
    assert.equal(ctx.repository.queryCount, 1);
  });

  it('actively invalidates cache on activity, trip, and collaborator mutations', async () => {
    // Warm cache
    const warm = await fetch(`${ctx.baseUrl}/api/trips/trip_kyoto_2026/itinerary`);
    assert.equal(warm.headers.get('x-cache'), 'MISS');

    // Add activity -> invalidates key
    const addRes = await fetch(`${ctx.baseUrl}/api/trips/trip_kyoto_2026/activities`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ day: 2, time: '10:00', title: 'Kinkaku-ji', estimatedCostUsd: 10 }),
    });
    assert.equal(addRes.status, 201);
    const createdAct = await addRes.json();
    assert.equal(await ctx.redis.get('itinerary:v1:trip:trip_kyoto_2026'), null);

    // Next read is a MISS and reflects new activity
    const afterAdd = await fetch(`${ctx.baseUrl}/api/trips/trip_kyoto_2026/itinerary`);
    assert.equal(afterAdd.headers.get('x-cache'), 'MISS');
    const afterAddBody = await afterAdd.json();
    assert.equal(afterAddBody.summary.totalActivities, 3);
    assert.equal(afterAddBody.summary.totalEstimatedCostUsd, 45);

    // Update activity -> invalidates key
    const patchActRes = await fetch(
      `${ctx.baseUrl}/api/trips/trip_kyoto_2026/activities/${createdAct.id}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ estimatedCostUsd: 20 }),
      }
    );
    assert.equal(patchActRes.status, 200);
    assert.equal(await ctx.redis.get('itinerary:v1:trip:trip_kyoto_2026'), null);

    // Add collaborator -> invalidates key (after re-warming)
    await fetch(`${ctx.baseUrl}/api/trips/trip_kyoto_2026/itinerary`);
    const collabRes = await fetch(`${ctx.baseUrl}/api/trips/trip_kyoto_2026/collaborators`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'usr_2', name: 'Aisha', role: 'editor' }),
    });
    assert.equal(collabRes.status, 200);
    assert.equal(await ctx.redis.get('itinerary:v1:trip:trip_kyoto_2026'), null);

    const finalRes = await fetch(`${ctx.baseUrl}/api/trips/trip_kyoto_2026/itinerary`);
    assert.equal(finalRes.headers.get('x-cache'), 'MISS');
    const finalBody = await finalRes.json();
    assert.equal(finalBody.summary.collaboratorCount, 2);
    assert.equal(finalBody.summary.totalEstimatedCostUsd, 55);
  });

  it('coalesces concurrent cache-miss requests (single-flight stampede protection)', async () => {
    await new Promise((resolve) => ctx.server.close(resolve));
    ctx = await startTestServer({ simulatedLatencyMs: 20 });

    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        fetch(`${ctx.baseUrl}/api/trips/trip_kyoto_2026/itinerary`)
      )
    );

    for (const res of responses) {
      assert.equal(res.status, 200);
    }
    assert.equal(ctx.repository.queryCount, 1, '10 concurrent cold reads should trigger only 1 DB query');
    assert.equal(ctx.cache.metrics.coalesced, 9);
  });

  it('fails open (X-Cache: BYPASS) when Redis is unavailable', async () => {
    ctx.redis.simulateError = true;

    const res = await fetch(`${ctx.baseUrl}/api/trips/trip_kyoto_2026/itinerary`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-cache'), 'BYPASS');
    const body = await res.json();
    assert.equal(body.trip.id, 'trip_kyoto_2026');
    assert.equal(ctx.repository.queryCount, 1);
  });

  it('does not cache 404 responses for nonexistent trips', async () => {
    const res = await fetch(`${ctx.baseUrl}/api/trips/trip_missing/itinerary`);
    assert.equal(res.status, 404);
    assert.equal(await ctx.redis.get('itinerary:v1:trip:trip_missing'), null);
  });
});
