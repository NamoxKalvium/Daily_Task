# Day 9 – Networking & HTTP Debugging (Restaurant Reservation System)

End-to-end investigation of a browser-to-server HTTPS request path for a **Restaurant Reservation System** (`src/reservationServer.js`) enforcing **party size** (`1–8`), **slot availability** (`12` seats per seating slot: `18:00`, `19:30`, `21:00`), and **cancellation cutoff** (`2` hours before seating).

## Assumptions

- **Local DNS & TLS simulation**: Production domain `api.bistro.local` is mapped to `127.0.0.1:4443` via `curl --resolve` against an ephemeral self-signed X.509 certificate (`SAN: DNS:api.bistro.local, IP:127.0.0.1`) generated in `/tmp/day09-certs`.
- **Single-node in-memory state**: Reservations and `X-Idempotency-Key` records are stored in memory per server process (`SLOT_CAPACITY = 12`, `MIN_PARTY_SIZE = 1`, `MAX_PARTY_SIZE = 8`, `CANCELLATION_CUTOFF_MS = 2h`).
- **Deterministic time for cancellation tests**: `DELETE /api/v1/reservations/:id` reads `X-Simulated-Now` (or `nowProvider` in unit tests) so late vs. on-time cancellations are reproducible at any wall-clock time.
- **Browser origin model**: The booking web app runs on `http://localhost:5173` during local development, while the API server initially allows only `https://reserve.bistro.local`.

## Browser-to-Server Request Path

```mermaid
sequenceDiagram
    autonumber
    participant Browser as Browser (http://localhost:5173)
    participant DNS as DNS Resolver (/etc/hosts / Recursive)
    participant Server as Reservation API (https://api.bistro.local:4443)

    Browser->>DNS: 1. Query A/AAAA for api.bistro.local
    DNS-->>Browser: 127.0.0.1 (or ::1)
    Browser->>Server: 2. TCP 3-way handshake (SYN -> SYN-ACK -> ACK)
    Browser->>Server: 3. TLS handshake (ClientHello + SNI: api.bistro.local, cert verify)
    Browser->>Server: 4. OPTIONS /api/v1/reservations (Origin + Access-Control-Request-*)
    Server-->>Browser: 204 No Content (Access-Control-Allow-Origin/Methods/Headers)
    Browser->>Server: 5. POST /api/v1/reservations (JSON body + X-Idempotency-Key)
    Server-->>Browser: 201 Created (Location: /api/v1/reservations/res_...)
```

## Networking & HTTP Concepts Applied to Restaurant Reservations

### 1. DNS (Domain Name System)
- Before opening a socket, the browser resolves the API hostname (`api.bistro.local` or `localhost`) to an IP address (`127.0.0.1` IPv4 / `::1` IPv6) using the OS resolver (`/etc/hosts` / mDNS / recursive DNS).
- If DNS fails (`ENOTFOUND` / `NXDOMAIN`) or returns a stale IP after a blue/green deploy, the browser never reaches the reservation server and cannot even check table availability.

### 2. TCP & TLS
- **TCP**: Establishes a reliable byte stream (`SYN`, `SYN-ACK`, `ACK`) on port `4443`. A closed port or firewall drop causes `ECONNREFUSED` (`curl: (7)`) or a connect timeout.
- **TLS**: Wraps the TCP stream with encryption and server identity verification. The client sends **SNI** (`api.bistro.local`) in `ClientHello`, verifies the server's X.509 certificate against its trust store (`--cacert` in `curl`), and negotiates symmetric keys. Without trusting the self-signed cert, `curl` fails with exit code `60` (`SSL certificate problem`).

### 3. HTTP Status Codes in Reservation Workflows
| Status | Meaning in This System | Endpoint / Trigger |
| :--- | :--- | :--- |
| `200 OK` | Availability retrieved, reservation cancelled, or idempotent `X-Idempotency-Key` replay | `GET /api/v1/availability`, `DELETE /api/v1/reservations/:id`, `POST` replay |
| `201 Created` | New reservation confirmed and seats deducted from the slot | `POST /api/v1/reservations` |
| `204 No Content` | CORS preflight approved; no response body needed | `OPTIONS /api/v1/reservations` |
| `400 Bad Request` | Invalid `date`, `slot`, `guestName`, or `partySize` outside `1..8` | `GET /api/v1/availability`, `POST /api/v1/reservations` |
| `403 Forbidden` | CORS origin, method, or custom header rejected by server policy | `OPTIONS` / `POST` from disallowed `Origin` |
| `404 Not Found` | Unknown reservation ID on cancellation | `DELETE /api/v1/reservations/:id` |
| `409 Conflict` | Requested `partySize` exceeds remaining slot seats (`SLOT_CAPACITY_EXCEEDED`), already cancelled, or within 2-hour cutoff (`CANCELLATION_WINDOW_CLOSED`) | `POST /api/v1/reservations`, `DELETE /api/v1/reservations/:id` |

### 4. CORS (Cross-Origin Resource Sharing)
- Browsers enforce the **Same-Origin Policy**: a booking UI at `http://localhost:5173` (scheme `http`, host `localhost`, port `5173`) is cross-origin to `https://api.bistro.local:4443`.
- Because `POST /api/v1/reservations` sends `Content-Type: application/json` and `X-Idempotency-Key`, it is **not** a CORS simple request—the browser automatically sends an `OPTIONS` preflight first with `Origin`, `Access-Control-Request-Method: POST`, and `Access-Control-Request-Headers: content-type,x-idempotency-key`.
- The browser only dispatches the `POST` if the `OPTIONS` response includes matching `Access-Control-Allow-Origin`, `Access-Control-Allow-Methods`, and `Access-Control-Allow-Headers`.

## Reproduced Failure Case & Diagnosis

- **Symptom**: A diner on the local frontend (`http://localhost:5173`) submits a reservation, and the browser aborts the `POST /api/v1/reservations` request with a CORS error before the reservation handler ever runs.
- **Reproduction command** (from `scripts/reproduce-debug.sh`):
  ```bash
  curl -sS -i --cacert /tmp/day09-certs/cert.pem \
    --resolve api.bistro.local:4443:127.0.0.1 \
    -X OPTIONS \
    -H "Origin: http://localhost:5173" \
    -H "Access-Control-Request-Method: POST" \
    -H "Access-Control-Request-Headers: content-type,x-idempotency-key" \
    "https://api.bistro.local:4443/api/v1/reservations"
  ```
- **Observed failure output**:
  ```http
  HTTP/1.1 403 Forbidden
  Content-Type: application/json; charset=utf-8
  Content-Length: 99
  Vary: Origin

  {"error":"CORS_ORIGIN_DENIED","message":"Origin 'http://localhost:5173' is not in ALLOWED_ORIGINS"}
  ```
- **Diagnosis**:
  1. DNS (`localhost` -> `127.0.0.1`), TCP, and TLS all succeeded—this is not a transport failure.
  2. The server's `ALLOWED_ORIGINS` defaulted to `["https://reserve.bistro.local"]`, omitting `http://localhost:5173`.
  3. Because the `OPTIONS` preflight returned `403 Forbidden` without `Access-Control-Allow-Origin`, the browser blocked the subsequent `POST /api/v1/reservations`.
- **Fix**: Add `http://localhost:5173` to `ALLOWED_ORIGINS` (`ALLOWED_ORIGINS="https://reserve.bistro.local,http://localhost:5173"`), returning `204 No Content` with `Access-Control-Allow-Origin: http://localhost:5173`, `Access-Control-Allow-Methods: GET, POST, DELETE, OPTIONS`, and `Access-Control-Allow-Headers: Content-Type, X-Idempotency-Key`.

## How We Tested the Result

### 1. Automated Unit & Integration Tests (`npm test`)
```text
> day-09-networking-http-restaurant@1.0.0 test
> node --test test/reservation.test.js

✔ CORS preflight rejects disallowed origin with 403 and no Access-Control-Allow-Origin (13.33625ms)
✔ CORS preflight succeeds with 204 for allowed origin and headers (3.085833ms)
✔ Party size validation enforces 1..8 range with 400 Bad Request (1.904375ms)
✔ Availability, 409 slot capacity conflict, idempotency replay, and 2h cancellation rule (4.980333ms)
ℹ tests 4
ℹ pass 4
ℹ fail 0
```

### 2. End-to-End HTTPS + CORS Reproduction Script (`sh scripts/reproduce-debug.sh`)
Observed output:
```text
=== 1. DNS RESOLUTION ===
dns.lookup(localhost): [{"address":"::1","family":6},{"address":"127.0.0.1","family":4}]

=== 3. TCP + TLS HANDSHAKE CHECK (curl -sv --cacert) ===
HTTP/1.1 200 OK
Content-Type: application/json; charset=utf-8

=== 4. REPRODUCE FAILURE: CORS PREFLIGHT FROM http://localhost:5173 ===
HTTP/1.1 403 Forbidden
Vary: Origin
{"error":"CORS_ORIGIN_DENIED","message":"Origin 'http://localhost:5173' is not in ALLOWED_ORIGINS"}

=== 6. VERIFY FIXED CORS PREFLIGHT (204 No Content) ===
HTTP/1.1 204 No Content
Access-Control-Allow-Origin: http://localhost:5173
Vary: Origin
Access-Control-Allow-Methods: GET, POST, DELETE, OPTIONS
Access-Control-Allow-Headers: Content-Type, X-Idempotency-Key
Access-Control-Max-Age: 600

=== 7. VERIFY AVAILABILITY & RESERVATION LIFECYCLE ===
--- GET /api/v1/availability?date=2026-12-03&partySize=4 (200 OK) ---
{"date":"2026-12-03","partySize":4,"slots":[{"slot":"18:00","capacity":12,"bookedSeats":0,"remainingSeats":12,"available":true},{"slot":"19:30","capacity":12,"bookedSeats":0,"remainingSeats":12,"available":true},{"slot":"21:00","capacity":12,"bookedSeats":0,"remainingSeats":12,"available":true}]}
--- POST /api/v1/reservations (partySize=4 -> 201 Created) ---
{"outcome":"created","reservation":{"id":"res_ee4fb03e","guestName":"Amina","date":"2026-12-03","slot":"19:30","partySize":4,"status":"confirmed","createdAt":"2026-12-03T05:42:30.968Z"}}
--- POST /api/v1/reservations (partySize=10 -> 400 Bad Request) ---
{"error":"INVALID_PARTY_SIZE","message":"partySize must be an integer between 1 and 8"}
--- POST /api/v1/reservations (partySize=8 twice -> 201 then 409 Conflict) ---
{"outcome":"created","reservation":{"id":"res_e42b171d","guestName":"Noah","date":"2026-12-03","slot":"19:30","partySize":8,"status":"confirmed","createdAt":"2026-12-03T05:42:31.028Z"}}
{"error":"SLOT_CAPACITY_EXCEEDED","message":"Requested 2 seats for 2026-12-03 19:30, but only 0 remain","remainingSeats":0}
--- DELETE /api/v1/reservations/res_ee4fb03e inside 2h cutoff -> 409 Conflict ---
{"error":"CANCELLATION_WINDOW_CLOSED","message":"Reservations cannot be cancelled within 2 hours of the seating time","cutoffHours":2}
--- DELETE /api/v1/reservations/res_ee4fb03e outside 2h cutoff -> 200 OK ---
{"outcome":"cancelled","reservation":{"id":"res_ee4fb03e","guestName":"Amina","date":"2026-12-03","slot":"19:30","partySize":4,"status":"cancelled","createdAt":"2026-12-03T05:42:30.968Z","cancelledAt":"2026-12-03T16:00:00.000Z"}}
```
