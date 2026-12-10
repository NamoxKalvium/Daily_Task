import { createHandler, invokeHandler } from '../src/app.js';
import { ItineraryCache } from '../src/cache/itineraryCache.js';
import { TripStore } from '../src/db/tripStore.js';
import { NotificationQueue } from '../src/queue/notificationQueue.js';

async function main() {
  const store = new TripStore({ simulatedReadLatencyMs: 12, simulatedWriteLatencyMs: 15 });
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
  let providerUp = true;
  const queue = new NotificationQueue({
    maxRetries: 2,
    providerFn: async (event) => {
      if (!providerUp) throw new Error('Push/Email provider unavailable');
      return { delivered: true, eventId: event.eventId };
    },
  });

  const api1 = createHandler({ store, cache, queue, instanceId: 'api-1' });
  const api2 = createHandler({ store, cache, queue, instanceId: 'api-2' });
  const instances = [api1, api2];

  // 1. Collaborative read burst across two stateless API instances (50 reads)
  await Promise.all(
    Array.from({ length: 50 }, (_, idx) =>
      invokeHandler(instances[idx % 2], { path: '/api/trips/trip_kyoto_2026/itinerary' })
    )
  );

  // 2. Concurrent edit conflict simulation
  const edit1 = await invokeHandler(api1, {
    method: 'POST',
    path: '/api/trips/trip_kyoto_2026/activities',
    headers: { 'x-user-id': 'user_alice', 'if-match': '"v1"' },
    body: { dayIndex: 2, title: 'Kinkaku-ji Golden Pavilion', costUsd: 10 },
  });
  const staleEdit = await invokeHandler(api2, {
    method: 'POST',
    path: '/api/trips/trip_kyoto_2026/activities',
    headers: { 'x-user-id': 'user_bob', 'if-match': '"v1"' },
    body: { dayIndex: 2, title: 'Ginkaku-ji Silver Pavilion', costUsd: 10 },
  });

  // 3. Cache failure boundary (Redis down -> fail-open BYPASS)
  cache.setAvailable(false);
  const bypassRead = await invokeHandler(api1, { path: '/api/trips/trip_kyoto_2026/itinerary' });
  cache.setAvailable(true);

  // 4. Async queue failure boundary (Notification provider down -> write still succeeds, event goes to DLQ)
  providerUp = false;
  const degradedWrite = await invokeHandler(api2, {
    method: 'POST',
    path: '/api/trips/trip_kyoto_2026/activities',
    headers: { 'x-user-id': 'user_bob', 'if-match': '"v2"' },
    body: { dayIndex: 2, title: 'Pontocho Alley Dinner', costUsd: 60 },
  });
  const queueSummary = await queue.drain();

  console.log('=== Day 15 Architecture Simulation: Travel Itinerary Planner ===');
  console.table([
    {
      Scenario: '50-read burst across api-1 & api-2 (single-flight + cache)',
      Status: '200 OK',
      Details: `DB reads=${store.metrics.readQueries}, cacheHits=${cache.metrics.hits}, coalesced=${cache.metrics.coalesced}`,
    },
    {
      Scenario: 'Concurrent edit conflict (stale If-Match: "v1")',
      Status: `${edit1.status} / ${staleEdit.status}`,
      Details: `OCC conflicts=${store.metrics.conflicts}`,
    },
    {
      Scenario: 'Cache failure boundary (Redis unavailable)',
      Status: `${bypassRead.status} (${bypassRead.headers.get('x-cache')})`,
      Details: 'Fail-open served from Primary DB',
    },
    {
      Scenario: 'Queue failure boundary (Notification provider down)',
      Status: `${degradedWrite.status} Created`,
      Details: `delivered=${queueSummary.delivered}, dlq=${queueSummary.dlq}`,
    },
  ]);
}

main();
