# Day 15 – System Design Fundamentals (Travel Itinerary Planner)

System design and runnable architecture verification for a **collaborative travel itinerary planner** supporting **saved trips**, **day-ordered activities**, and **multi-user itinerary collaboration**.

---

## Component-Level Architecture

```mermaid
flowchart LR
    C["Web / Mobile Clients<br/>(Trip Owner, Editors, Viewers)"] -->|HTTPS REST + ETag / If-Match| LB["API Gateway / Load Balancer<br/>(TLS, JWT Auth, Rate Limit)"]

    LB --> API1["Stateless Itinerary API<br/>Instance 1"]
    LB --> API2["Stateless Itinerary API<br/>Instance N"]

    API1 -->|Cache-Aside GET / DEL| REDIS["Redis Cache<br/>itinerary:v1:trip:{tripId}<br/>TTL 300s + jitter"]
    API2 -->|Cache-Aside GET / DEL| REDIS

    API1 -->|Reads & OCC Writes<br/>If-Match version| DB[("Primary DB<br/>PostgreSQL / Document Store<br/>trips, activities, collaborators, outbox")]
    API2 -->|Reads & OCC Writes<br/>If-Match version| DB

    DB -.->|Async Replication| DBR[("DB Read Replica<br/>List & Search Queries")]

    API1 -->|Publish Trip Event| Q["Event Queue<br/>(Redis Streams / SQS + DLQ)"]
    API2 -->|Publish Trip Event| Q

    Q --> W["Async Notification & Export Worker<br/>(Email / Push / Live Fan-out)"]
    W -->|Retries + Dead-Letter Queue| EXT["External Push / SMTP Providers"]
```

---

## Component Identification & Justifications

| Component | Role in Travel Itinerary Planner | Justification |
| :--- | :--- | :--- |
| **API (`Stateless Itinerary API`)** | Exposes `GET /api/trips/:tripId/itinerary`, `POST/PATCH/DELETE .../activities`, and `POST .../collaborators`. Enforces RBAC (`owner`, `editor`, `viewer`) and **Optimistic Concurrency Control** (`ETag` / `If-Match: "vN"`). | Keeping the API stateless allows any instance behind the Load Balancer to serve any collaborator without sticky sessions, while `If-Match` prevents two collaborators from silently overwriting each other's day edits. |
| **DB (`Primary DB`)** | Durable source of truth for `trips` (metadata + `version`), `activities` (`dayIndex`, `sortOrder`, `costUsd`), `collaborators` (ACL roles), and `outbox` events. | Collaborative trip planning requires **ACID transactions** when bumping trip `version`, inserting activities, and recording collaborator permissions so ACLs and itinerary state never diverge. |
| **Cache (`Redis`) — Justified** | **Cache-aside** for `GET /api/trips/:tripId/itinerary` under key `itinerary:v1:trip:{tripId}` (`300s` TTL + `0–30s` jitter), **single-flight** request coalescing on cold misses, and **active `DEL` invalidation** on every write. | Collaboration is heavily read-skewed (20:1–100:1 reads vs. writes) as group members repeatedly open, refresh, and poll the shared trip. Caching avoids re-aggregating trip + activities + collaborators + total cost on every view. |
| **Queue (`Event Queue + Worker`) — Justified** | Buffers `ACTIVITY_ADDED` / `COLLABORATOR_ADDED` events asynchronously for collaborator invite emails, push notifications, and live change fan-out, with bounded retries and a **Dead-Letter Queue (DLQ)**. | Sending emails/push notifications or rendering exports synchronously inside `POST /activities` would inflate p95 write latency and couple trip saves to third-party SMTP/push provider uptime. |

---

## Bottleneck, Failure Boundaries & Scaling Option

### Primary Bottleneck
- **Hot-trip DB read/write contention**: When a large group plans a trip together, `GET /api/trips/:tripId/itinerary` repeatedly aggregates `trips + activities + collaborators + cost totals`, while concurrent `POST/PATCH` mutations contend on the single `trip.version` row for optimistic locking.
- **Mitigation**: Redis cache-aside + single-flight coalescing absorbs 90%+ of repeated reads on hot trips, leaving the primary DB to handle only mutations and initial cold-cache hydrations.

### Failure Boundaries
1. **Cache Failure Boundary (Fail-Open)**: If Redis is unreachable, the API sets `X-Cache: BYPASS` and falls back to the Primary DB so users can still view and save trips.
2. **Async Queue / Provider Failure Boundary (Isolated via DLQ)**: If the notification worker or SMTP/push gateway is down, trip mutations still return `201 Created` immediately; failed delivery jobs retry and move to the DLQ without blocking or rolling back saved itinerary changes.
3. **Primary DB Failure Boundary (Consistency Boundary)**: Mutations fail fast (`503`) rather than accepting unpersisted writes, while Redis can continue serving cached `GET` itineraries within TTL.

### Scaling Option (and Justification)
- **Horizontal Stateless API Scaling + DB Read Replicas (with `tripId`-scoped partitioning later)**:
  - Stateless API instances scale horizontally behind the Load Balancer on CPU/RPS because all state lives in DB, Redis, and the Queue.
  - Adding **DB Read Replicas** offloads trip-list/search queries and cache-miss aggregations from the primary writer.
  - If write volume grows further, `activities` and `outbox` can be **sharded/partitioned by `trip_id`** because almost every itinerary query is scoped to a single `trip_id`.

---

## Runnable Verification & Test Output

Zero external npm dependencies (`Node.js >= 20`).

```bash
cd day-15-system-design-itinerary
npm test
npm run simulate
```

### `npm test` Output

```text
▶ Day 15 – System design for collaborative travel itinerary planner
  ✔ serves cache-aside reads (MISS -> HIT) and actively invalidates on write (20.118625ms)
  ✔ enforces optimistic concurrency control (409 Conflict) and RBAC (403 Forbidden) (17.664708ms)
  ✔ cache failure boundary: fails open (X-Cache: BYPASS) when Redis is unavailable (5.997166ms)
  ✔ queue failure boundary: trip save succeeds even when notification provider is down (moves to DLQ) (6.097125ms)
  ✔ horizontal scaling: multiple stateless API instances share DB, cache, and queue consistently (17.65475ms)
✔ Day 15 – System design for collaborative travel itinerary planner (68.210375ms)
ℹ tests 6
ℹ suites 0
ℹ pass 6
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 133.9605
```

### `npm run simulate` Output

```text
=== Day 15 Architecture Simulation: Travel Itinerary Planner ===
┌─────────┬──────────────────────────────────────────────────────────────┬────────────────┬─────────────────────────────────────────┐
│ (index) │ Scenario                                                     │ Status         │ Details                                 │
├─────────┼──────────────────────────────────────────────────────────────┼────────────────┼─────────────────────────────────────────┤
│ 0       │ '50-read burst across api-1 & api-2 (single-flight + cache)' │ '200 OK'       │ 'DB reads=2, cacheHits=0, coalesced=49' │
│ 1       │ 'Concurrent edit conflict (stale If-Match: "v1")'            │ '201 / 409'    │ 'OCC conflicts=1'                       │
│ 2       │ 'Cache failure boundary (Redis unavailable)'                 │ '200 (BYPASS)' │ 'Fail-open served from Primary DB'      │
│ 3       │ 'Queue failure boundary (Notification provider down)'        │ '201 Created'  │ 'delivered=0, dlq=2'                    │
└─────────┴──────────────────────────────────────────────────────────────┴────────────────┴─────────────────────────────────────────┘
```

---

## Trade-off Note

I chose **Optimistic Concurrency Control (`ETag` / `If-Match` version check returning `409 Conflict`) + Cache-Aside `DEL`** over **Last-Write-Wins (LWW)** or **CRDTs/Operational Transformation**, and **asynchronous queue-based notifications** over **synchronous fan-out**:

- **OCC (`409`) vs. LWW / CRDTs**: In a travel itinerary, silent LWW can drop a collaborator's restaurant or flight booking, while full CRDTs add significant client/server complexity. OCC is simple to implement with a single `version` column and guarantees no silent data loss, at the trade-off that a concurrent editor must refresh and retry on `409`.
- **Async Queue vs. Synchronous Fan-out**: Decoupling collaborator notifications keeps trip-save latency low and isolates the core itinerary workflow from third-party email/push outages, at the trade-off of eventual consistency (notifications arrive seconds later, or land in the DLQ if the provider is down).
