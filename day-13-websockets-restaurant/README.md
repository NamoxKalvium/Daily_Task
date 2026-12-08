# Day 13 – WebSockets & Realtime Events (Restaurant Reservation System)

A zero-dependency Node.js implementation of a **Live Table Availability & Reservation Status Feed** over RFC 6455 WebSockets (`/ws`) for a **Restaurant Reservation System** enforcing **party size** (`1–8`), **slot availability** (`12` seats per seating slot: `18:00`, `19:30`, `21:00`), and **cancellation rules** (`2`-hour cutoff before seating).

## Assumptions

- **Single-node in-memory state**: Reservations, seat counts, and per-channel replay buffers (`REPLAY_BUFFER_SIZE=100` by default) live in memory per server process (`src/reservationStore.js`, `src/realtimeHub.js`). Multi-node scaling would back `RealtimeHub` with Redis Pub/Sub + Streams.
- **Restaurant capacity model**: Each `(date, slot)` has `SLOT_CAPACITY = 12` seats, `MIN_PARTY_SIZE = 1`, `MAX_PARTY_SIZE = 8`, and `CANCELLATION_CUTOFF_MS = 2h` (`18:00`, `19:30`, `21:00` UTC).
- **Deterministic time for cancellation rules**: `DELETE /api/v1/reservations/:id` accepts `X-Simulated-Now` (or `nowProvider` in tests) so on-time vs. late (`< 2h`) cancellations are reproducible.
- **Auth secret**: `RESERVATION_AUTH_SECRET` (>= 16 chars) signs HMAC-SHA256 bearer tokens (`src/auth.js`).

## Realtime Architecture

```mermaid
sequenceDiagram
    autonumber
    participant Diner as Diner Browser (WS Client)
    participant Host as Host Stand (WS Client)
    participant Server as HTTP + WS Server (/ws)
    participant Store as ReservationStore

    Diner->>Server: GET /ws?token=<diner_jwt> (Upgrade: websocket)
    Server-->>Diner: 101 Switching Protocols + connection.ack
    Diner->>Server: {"action":"subscribe","channel":"availability:2026-12-10"}
    Server-->>Diner: availability.snapshot (seq: 0, remainingSeats: 12)

    Host->>Server: POST /api/v1/reservations (partySize: 8, 19:30)
    Server->>Store: createReservation()
    Store-->>Server: reservation.confirmed
    Server-->>Diner: availability.updated (seq: 1, remainingSeats: 4, status: "LIMITED")
    Server-->>Host: reservation.confirmed (seq: 1, host:floor)
```

## Event Names & Payloads

All server-to-client messages use a uniform versioned envelope:

```json
{
  "eventId": "evt_000002",
  "event": "availability.updated",
  "version": 1,
  "channel": "availability:2026-12-10",
  "seq": 1,
  "occurredAt": "2026-12-08T12:00:00.000Z",
  "payload": {}
}
```

### Client-to-Server Commands

| Action | Payload | Purpose |
| :--- | :--- | :--- |
| `subscribe` | `{ "action": "subscribe", "channel": "availability:2026-12-10", "lastSeq": 0 }` | Join a channel and optionally replay missed events since `lastSeq` |
| `unsubscribe` | `{ "action": "unsubscribe", "channel": "availability:2026-12-10" }` | Leave a channel |
| `ping` | `{ "action": "ping", "clientTime": 1733659200000 }` | Application-level latency check |

### Server-to-Client Events

| Event | Channel | Payload |
| :--- | :--- | :--- |
| `connection.ack` | `system` | `{ userId, role, serverTime }` |
| `availability.snapshot` | `availability:<date>` | `{ date, seq, slots: { "18:00": { capacity, bookedSeats, remainingSeats, maxPartySizeAvailable, status }, ... } }` |
| `availability.updated` | `availability:<date>` | `{ date, slot, reason: "RESERVATION_CONFIRMED" \| "RESERVATION_CANCELLED", deltaSeats, partySize, capacity, bookedSeats, remainingSeats, maxPartySizeAvailable, status }` |
| `reservation.confirmed` | `reservations:<userId>`, `host:floor` | `{ reservationId, userId, guestName, date, slot, partySize, status: "CONFIRMED", cancellationDeadline }` |
| `reservation.cancelled` | `reservations:<userId>`, `host:floor` | `{ reservationId, userId, date, slot, partySize, status: "CANCELLED", cancelledAt }` |
| `replay.complete` | `<channel>` | `{ channel, replayedCount, currentSeq }` |
| `error` | `system` | `{ code: "FORBIDDEN" \| "INVALID_CHANNEL" \| "BAD_MESSAGE", message }` |

## Authorization

1. **Handshake authentication (`src/wsServer.js`, `src/auth.js`)**: Clients authenticate during the HTTP `Upgrade` request using `Authorization: Bearer <token>` or `?token=<token>` (for browser `WebSocket` clients). Missing, tampered, or expired tokens are rejected with `HTTP 401` before completing the `101 Switching Protocols` handshake.
2. **Channel-level RBAC (`src/realtimeHub.js`)**:
   - `availability:<YYYY-MM-DD>`: Accessible to any authenticated `diner` or `host`.
   - `reservations:me` / `reservations:<userId>`: Diners may only subscribe to their own `userId`; cross-user subscriptions return `error` (`FORBIDDEN`).
   - `host:floor`: Restricted strictly to `role === "host"`; `diner` tokens receive `FORBIDDEN`.

## Reconnect Behavior

- **Exponential backoff with jitter (`src/wsClient.js`)**: On unexpected socket closure (excluding intentional `close()` or policy/auth closure `1008`), `ReservationRealtimeClient` waits `min(maxDelayMs, baseDelayMs * 2^attempt + jitter)` before reconnecting.
- **Heartbeat**: `WebSocketServer` sends RFC 6455 `PING` frames every `HEARTBEAT_INTERVAL_MS` (`15000ms`) and closes unresponsive sockets that fail to `PONG`.
- **Resuming with `lastSeq`**: On reconnect, the client automatically re-subscribes with its `lastSeq` per channel:
  - If `lastSeq` is within the server's bounded replay buffer (`REPLAY_BUFFER_SIZE`), the server replays only missed events (`seq > lastSeq`) followed by `replay.complete`.
  - If `lastSeq` is older than the buffer, the server sends a fresh `availability.snapshot` so the client converges without drift.

## Stale & Duplicate Event Handling

1. **Duplicate `eventId` filtering**: `ReservationRealtimeClient` maintains a bounded `seenEventIds` set (`maxSeenEventIds = 500`). Any re-delivered event with a previously seen `eventId` is dropped (`duplicatesDropped++`).
2. **Monotonic `seq` check**: Each channel carries a strictly increasing `seq` (`1, 2, 3, ...`). For delta events (`availability.updated`, `reservation.*`), any message with `seq <= lastSeqByChannel[channel]` is dropped as stale (`staleDropped++`). Authoritative `availability.snapshot` events are accepted as long as `seq >= lastSeqByChannel[channel]`.

## Documented Failure Case

- **Scenario**: *Abrupt mobile disconnect during concurrent booking & buffer overflow*.
  1. A diner views `availability:2026-12-10` (`seq: 0`, `18:00` has `12` seats).
  2. Their socket drops abruptly while two bookings (`seq: 1`, `seq: 2`) consume `8` seats (`4` remaining).
  3. On reconnect with `lastSeq: 0`, the server replays `seq: 1` and `seq: 2` + `replay.complete`, converging the client's local availability map to `4` seats.
  4. If the diner was offline longer than `REPLAY_BUFFER_SIZE` (e.g., `seq` advanced to `4` while buffer size is `3`), `lastSeq: 0` cannot be replayed from the ring buffer—the server automatically falls back to `availability.snapshot` (`seq: 4`), preventing stale UI state and avoiding `409 SLOT_CAPACITY_EXCEEDED` surprises on submit.

## How It Was Tested

Implemented an integration & unit test suite in [test/realtimeReservation.test.js](./test/realtimeReservation.test.js) using `node --test` and Node's built-in `WebSocket` client:

```bash
npm --prefix day-13-websockets-restaurant test
```

Verified 5/5 passing tests:
1. Rejects WebSocket upgrades with missing or expired HMAC-SHA256 tokens.
2. Enforces channel authorization (`diner` blocked from `host:floor` and `reservations:diner_bob`).
3. Broadcasts `availability.updated`, `reservation.confirmed`, and `reservation.cancelled` while enforcing party size (`1–8`), slot capacity (`12`), and the `2`-hour cancellation cutoff (`409 CANCELLATION_WINDOW_CLOSED`).
4. Replays missed events on abrupt socket drop + reconnect, and falls back to `availability.snapshot` when the gap exceeds `replayBufferSize`.
5. Drops duplicate `eventId`s and stale out-of-order `seq` numbers without corrupting client availability state.
