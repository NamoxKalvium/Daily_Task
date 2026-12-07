# Day 11 – Redis Caching (Travel Itinerary Planner)

A Redis **cache-aside** implementation for a **collaborative travel itinerary planner** (saved trips and itinerary collaboration), targeting the read-heavy `GET /api/trips/:tripId/itinerary` endpoint.

## Why This Endpoint?

In a collaborative itinerary planner, multiple trip participants (owners, editors, viewers) repeatedly open, refresh, and poll `GET /api/trips/:tripId/itinerary`, which aggregates trip metadata, day-ordered activities, cost summaries, and collaborator permissions. Writes (adding/editing activities, updating trip dates, managing collaborators) occur far less frequently than reads (often 20:1 to 100:1).

## Cache Design Specification

| Aspect | Design |
| :--- | :--- |
| **Read-Heavy Endpoint** | `GET /api/trips/:tripId/itinerary` |
| **Cache Key** | `itinerary:v1:trip:{tripId}` (e.g. `itinerary:v1:trip:trip_kyoto_2026`). The `v1` prefix enables zero-downtime payload schema evolution. |
| **TTL** | **300 seconds (5 minutes) + 0–30s random jitter** (`SET key value EX ttl`). Jitter prevents synchronized expiration stampedes across popular trips. |
| **Invalidation Strategy** | **Active `DEL` on write**: every mutation (`PATCH /api/trips/:tripId`, `POST/PATCH/DELETE .../activities`, `POST/DELETE .../collaborators`) deletes `itinerary:v1:trip:{tripId}` immediately after the DB write succeeds. |
| **Cache-Miss Behavior** | 1. Check Redis `GET`.<br>2. On miss, coalesce concurrent cold requests via **single-flight** (`inFlight` map) so only 1 DB aggregation runs.<br>3. Query primary DB; if found (`200`), store JSON in Redis with `EX` TTL. `404` responses are not cached.<br>4. **Fail-open (`X-Cache: BYPASS`)**: if Redis is unreachable, serve directly from the primary DB without failing the request. |

## Project Structure

- `src/cache/redisClient.js` — `InMemoryRedisClient` (zero-dependency default for tests/local runs) + `RespRedisClient` (minimal `node:net` RESP2 client when `REDIS_URL` is set).
- `src/cache/itineraryCache.js` — Cache-aside logic, `itinerary:v1:trip:{tripId}` key builder, TTL + jitter, single-flight coalescing, active `DEL` invalidation, and fail-open bypass.
- `src/db/tripRepository.js` — Simulated primary DB repository (`trips`, `activities`, `collaborators`) with `queryCount` and configurable `simulatedLatencyMs`.
- `src/app.js` / `src/server.js` — HTTP API exposing `GET /api/trips/:tripId/itinerary` (`X-Cache: HIT | MISS | BYPASS`) and mutating endpoints.
- `test/itineraryCache.test.js` — Unit & HTTP integration tests using `node:test`.
- `scripts/benchmark.js` — Before/After benchmark comparing uncached vs. Redis-cached reads.
- `docker-compose.yml` — Optional `redis:7-alpine` service (`REDIS_URL=redis://127.0.0.1:6379 npm start`).

## Running Locally

**Prerequisites:** Node.js `>= 20` (zero external `npm` dependencies).

```bash
cd day-11-redis-caching-itinerary

# Run test suite
npm test

# Run before/after benchmark
npm run benchmark

# Optional: start API server (uses in-memory Redis by default, or set REDIS_URL)
npm start
```

## Test Output

```text
▶ Day 11 – Redis caching for Travel Itinerary Planner
  ✔ caches GET /api/trips/:tripId/itinerary on miss with key itinerary:v1:trip:{id} and ~300s TTL, then serves hits with 0 DB queries (22.958042ms)
  ✔ actively invalidates cache on activity, trip, and collaborator mutations (7.797584ms)
  ✔ coalesces concurrent cache-miss requests (single-flight stampede protection) (23.204292ms)
  ✔ fails open (X-Cache: BYPASS) when Redis is unavailable (1.382334ms)
  ✔ does not cache 404 responses for nonexistent trips (0.71175ms)
✔ Day 11 – Redis caching for Travel Itinerary Planner (56.573041ms)
ℹ tests 5
ℹ suites 1
ℹ pass 5
ℹ fail 0
```

## Before / After Benchmark Output

Workload: **100 itinerary reads + 3 collaborative activity writes** (25ms simulated primary DB aggregation latency):

```text
=== Day 11 Benchmark: Collaborative Itinerary Reads (100 reads + 3 writes, 25ms DB latency) ===
┌─────────────────────┬────────────┬─────────────┬───────────┬───────────┬─────────────┬────────────────┬───────────┬───────────┐
│ (index)             │ totalReads │ totalWrites │ dbQueries │ cacheHits │ cacheMisses │ totalElapsedMs │ p50ReadMs │ p95ReadMs │
├─────────────────────┼────────────┼─────────────┼───────────┼───────────┼─────────────┼────────────────┼───────────┼───────────┤
│ Before (Uncached)   │ 100        │ 3           │ 103       │ 0         │ 0           │ 2858.9         │ 27.64     │ 28.47     │
│ After (Redis Cache) │ 100        │ 3           │ 7         │ 96        │ 4           │ 234.2          │ 0.32      │ 1.33      │
└─────────────────────┴────────────┴─────────────┴───────────┴───────────┴─────────────┴────────────────┴───────────┴───────────┘
DB Query Reduction: 93.2% (103 -> 7 queries)
Total Elapsed Speedup: 12.2x (2858.9ms -> 234.2ms)
```

## Trade-off Note

I chose **cache-aside with active `DEL` invalidation** and a **300s (+ jitter) TTL** instead of **write-through (`SET` on write)** or a **short TTL-only (e.g. 15s) cache**:

- **Why `DEL` over write-through `SET`?** In a collaborative itinerary, two editors can modify different activities concurrently. If both writers push full serialized payloads to Redis, the slower writer can overwrite newer state with a stale snapshot. Deleting the key (`DEL`) forces the next read to cleanly re-hydrate the latest merged state from the primary DB, trading one post-edit cache-miss latency penalty for simpler consistency.
- **Why 300s TTL?** Active `DEL` keeps collaborators seeing fresh edits immediately, while the 5-minute TTL bounds memory usage and acts as an eventual-consistency safety net if an out-of-band DB update or failed `DEL` occurs (at the cost of up to 5 minutes of staleness in that rare failure case).
