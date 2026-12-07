import { performance } from 'node:perf_hooks';
import { InMemoryRedisClient } from '../src/cache/redisClient.js';
import { ItineraryCache } from '../src/cache/itineraryCache.js';
import { TripRepository } from '../src/db/tripRepository.js';
import { createApp } from '../src/app.js';

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx];
}

function seedSampleTrip(repository) {
  repository.seedTrip(
    {
      id: 'trip_kyoto_2026',
      title: 'Autumn in Kyoto',
      destination: 'Kyoto, Japan',
      startDate: '2026-11-10',
      endDate: '2026-11-14',
    },
    [
      { id: 'act_1', day: 1, time: '09:00', title: 'Fushimi Inari Taisha', estimatedCostUsd: 0 },
      { id: 'act_2', day: 1, time: '13:00', title: 'Nishiki Market Lunch', estimatedCostUsd: 35 },
      { id: 'act_3', day: 2, time: '08:30', title: 'Arashiyama Bamboo Grove', estimatedCostUsd: 15 },
      { id: 'act_4', day: 3, time: '10:00', title: 'Kiyomizu-dera Temple', estimatedCostUsd: 12 },
    ],
    [
      { userId: 'usr_1', name: 'Namo', role: 'owner' },
      { userId: 'usr_2', name: 'Aisha', role: 'editor' },
      { userId: 'usr_3', name: 'Kenji', role: 'viewer' },
    ]
  );
}

/**
 * Simulates 100 itinerary reads interleaved with 4 collaborative edits
 * (25:1 read-to-write ratio) against a 25ms simulated primary DB query.
 */
async function runWorkload({ cached }) {
  const redis = new InMemoryRedisClient();
  if (!cached) {
    // Force bypass to measure uncached baseline through the exact same HTTP stack
    redis.simulateError = true;
  }
  const cache = new ItineraryCache(redis);
  const repository = new TripRepository({ simulatedLatencyMs: 25 });
  seedSampleTrip(repository);

  const server = createApp({ repository, cache });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const readLatenciesMs = [];
  const startTotal = performance.now();

  for (let i = 1; i <= 100; i += 1) {
    const t0 = performance.now();
    const res = await fetch(`${baseUrl}/api/trips/trip_kyoto_2026/itinerary`);
    await res.json();
    readLatenciesMs.push(performance.now() - t0);

    // Every 25 reads, a collaborator posts an activity update
    if (i % 25 === 0 && i < 100) {
      await fetch(`${baseUrl}/api/trips/trip_kyoto_2026/activities`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          day: 4,
          time: '15:00',
          title: `Tea Ceremony #${i / 25}`,
          estimatedCostUsd: 25,
        }),
      });
    }
  }

  const totalElapsedMs = performance.now() - startTotal;
  await new Promise((resolve) => server.close(resolve));

  readLatenciesMs.sort((a, b) => a - b);
  return {
    totalReads: 100,
    totalWrites: 3,
    dbQueries: repository.queryCount,
    cacheHits: cache.metrics.hits,
    cacheMisses: cache.metrics.misses,
    totalElapsedMs: Number(totalElapsedMs.toFixed(1)),
    p50ReadMs: Number(percentile(readLatenciesMs, 50).toFixed(2)),
    p95ReadMs: Number(percentile(readLatenciesMs, 95).toFixed(2)),
  };
}

const before = await runWorkload({ cached: false });
const after = await runWorkload({ cached: true });

const dbReductionPct = (((before.dbQueries - after.dbQueries) / before.dbQueries) * 100).toFixed(1);
const speedup = (before.totalElapsedMs / after.totalElapsedMs).toFixed(1);

console.log('=== Day 11 Benchmark: Collaborative Itinerary Reads (100 reads + 3 writes, 25ms DB latency) ===');
console.table({
  'Before (Uncached)': before,
  'After (Redis Cache)': after,
});
console.log(`DB Query Reduction: ${dbReductionPct}% (${before.dbQueries} -> ${after.dbQueries} queries)`);
console.log(`Total Elapsed Speedup: ${speedup}x (${before.totalElapsedMs}ms -> ${after.totalElapsedMs}ms)`);
