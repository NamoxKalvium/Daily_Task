# Day 12 – Security Review (Digital Wallet Simulator)

A security review and hardened backend implementation for a **Digital Wallet Simulator** covering **immutable transaction ledgers** and **idempotent payments**.

## 1. Threat Model

### 5 Critical Assets
1. **Wallet Balances & Immutable Transaction Ledger** — Double-entry debit/credit records and integer-cent balances (`src/walletService.js`).
2. **Idempotency Key Store** — Maps `(callerWalletId, Idempotency-Key)` to canonical payload SHA-256 hashes and cached responses to prevent double-charging and replay tampering.
3. **Token Signing Secret (`WALLET_AUTH_SECRET`)** — HMAC-SHA256 secret used by `src/auth.js` to sign and verify bearer tokens.
4. **User Financial & Account Metadata** — Wallet IDs, transaction histories, memos, and linked account/card references (masked to `****4242`).
5. **Security & Audit Logs** — Authentication failures and error logs that must never leak bearer tokens, secrets, or stack traces.

### 3 Key Threats & Mitigations

| Threat | Attack Scenario | Mitigation Implemented |
| :--- | :--- | :--- |
| **1. Broken Access Control (IDOR)** | Authenticated user `wallet_alice` requests `GET /api/wallets/wallet_bob/ledger` or sends `POST /api/payments` with `fromWalletId: "wallet_bob"`. | Derive caller identity strictly from the verified HMAC-SHA256 bearer token (`claims.walletId`). Any cross-wallet ledger read or mismatched `fromWalletId` returns `403 Forbidden` (`src/app.js`). |
| **2. Idempotency Replay Tampering & Concurrent Double-Spend** | Attacker reuses an `Idempotency-Key` with a modified `amountCents`/`toWalletId`, or fires 5 concurrent `$80` transfers against a `$100` balance. | Scope idempotency keys by `(callerWalletId, idempotencyKey)`, verify SHA-256 hash of canonical payload (`409 Conflict` on mismatch), and serialize transfers via `_withLock` (`src/walletService.js`) so concurrent requests cannot race past the balance check. |
| **3. Injection, Prototype Pollution & Sensitive-Data Exposure** | Attacker sends `__proto__` keys, negative/float `amountCents`, `<script>` memos, or triggers errors/logs to harvest raw card numbers or bearer tokens. | Reject `__proto__`/`constructor`/`prototype` keys, enforce positive integer cents and allowlisted regexes (`src/app.js`), mask `accountRef` to `****XXXX`, set `Cache-Control: no-store`, redact `authorization` in logs, and return generic `500` errors without stack traces. |

## 2. Security Checklist

- **Injection:** Strict JSON object parsing, prototype-pollution key rejection, regex allowlists for `walletId`/`Idempotency-Key`/`memo`, integer-cent bounds (`1..100_000_000`), and literal substring search (no `RegExp`/`eval` on `?q=`).
- **Broken Access Control:** Constant-time HMAC-SHA256 token verification (`crypto.timingSafeEqual`), expiration (`exp`) enforcement, and strict `claims.walletId` ownership checks on every `/api/*` route.
- **Sensitive-Data Exposure:** `maskAccountRef()` stores/returns only last 4 digits (`****4242`), `redactLogMetadata()` strips `authorization`/`token`/`secret`, and `Cache-Control: no-store` + `X-Content-Type-Options: nosniff` are set on all responses.
- **Secrets Handling:** Zero hardcoded fallback secrets. `createApp()` and `src/server.js` fail fast if `WALLET_AUTH_SECRET` is missing or `< 16` chars (see `.env.example`).

## 3. Payment & Security Flow Diagram

```mermaid
flowchart TD
    A["Client Request: POST /api/payments"] --> B{"Valid Bearer Token?"}
    B -- No --> C["401 Unauthorized + Redacted Log"]
    B -- Yes --> D{"fromWalletId == claims.walletId?"}
    D -- No --> E["403 Forbidden (IDOR Blocked)"]
    D -- Yes --> F{"Valid Input & No __proto__?"}
    F -- No --> G["400 Bad Request"]
    F -- Yes --> H["Acquire Wallet Lock (_withLock)"]
    H --> I{"Idempotency-Key Exists?"}
    I -- "Yes, Hash Differs" --> J["409 Conflict (Tamper Blocked)"]
    I -- "Yes, Hash Matches" --> K["200 OK (X-Idempotent-Replay: true)"]
    I -- No --> L{"Balance >= amountCents?"}
    L -- No --> M["422 Insufficient Funds"]
    L -- Yes --> N["Append Immutable DEBIT/CREDIT + Store Hash -> 201 Created"]
```

## 4. API Examples

**1. Idempotent Payment (`201 Created`, then `200 OK` on replay):**

```http
POST /api/payments HTTP/1.1
Authorization: Bearer <alice_token>
Idempotency-Key: idem_dinner_001
Content-Type: application/json

{"toWalletId":"wallet_bob","amountCents":3000,"memo":"Dinner split"}
```

**2. Tampered Replay (`409 Conflict`):**

```http
POST /api/payments HTTP/1.1
Authorization: Bearer <alice_token>
Idempotency-Key: idem_dinner_001
Content-Type: application/json

{"toWalletId":"wallet_bob","amountCents":9900,"memo":"Dinner split"}
```
Response: `409 Conflict` — `{"error":"Idempotency-Key already used with a different payment payload"}`

**3. Cross-Wallet IDOR Attempt (`403 Forbidden`):**

```http
GET /api/wallets/wallet_bob/ledger HTTP/1.1
Authorization: Bearer <alice_token>
```
Response: `403 Forbidden` — `{"error":"Forbidden: cannot access another user wallet"}`

## 5. Verification Evidence (`npm test`)

```bash
cd day-12-security-review-wallet
npm test
```

Observed output:

```text
▶ Day 12 – Security Review: Digital Wallet Simulator
  ✔ 1. Broken Access Control (IDOR): blocks reading another user ledger or spoofing fromWalletId (18.322875ms)
  ✔ 2. Idempotency: replays exact same payment safely (200) and rejects tampered payload (409) (7.252041ms)
  ✔ 3. Injection & Input Validation: rejects negative/float amounts, XSS memo, and __proto__ pollution (2.617375ms)
  ✔ 4. Sensitive-Data Exposure & Secrets Handling: masks account refs, redacts logs, and requires authSecret (1.978958ms)
  ✔ 5. Race-Condition Double-Spend: concurrent $80 payments from $100 wallet allow only 1 success (3.646208ms)
✔ Day 12 – Security Review: Digital Wallet Simulator (34.330375ms)
ℹ tests 5
ℹ suites 1
ℹ pass 5
ℹ fail 0
```
