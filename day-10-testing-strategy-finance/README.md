# Day 10 – Testing Strategy (Personal Finance Tracker)

A focused testing-strategy implementation for a **Personal Finance Tracker** covering **expense categorization** and **monthly budget alerts**.

## Setup & Running Tests

**Prerequisites:** Node.js `>= 20` (uses built-in `node:test`, `node:assert/strict`, `node:http`, and `fetch` with zero external dependencies).

```bash
cd day-10-testing-strategy-finance

# Run all tests (unit + integration)
npm test

# Run only unit tests
npm run test:unit

# Run only API integration tests
npm run test:integration
```

Optional local server start:

```bash
npm start
```

## Project Structure

- `src/categorizer.js` — Rule-based expense categorization and category normalization.
- `src/budgetService.js` — Integer-cents budget math, UTC month bucketing, alert threshold evaluation (`OK`, `WARNING`, `EXCEEDED`), and in-memory store.
- `src/app.js` / `src/server.js` — HTTP API (`POST /expenses`, `PUT /budgets/:month/:category`, `GET /budgets/:month/alerts`, `GET /health`).
- `test/budgetRules.unit.test.js` — 3 unit tests for business-rule edge cases.
- `test/expensesApi.integration.test.js` — Integration tests for `POST /expenses` over real HTTP.

## Test Cases & Bugs Prevented

| Test | Type | Setup & Assertions | Bugs Prevented |
| :--- | :--- | :--- | :--- |
| **Edge Case 1: Float precision & exact `80%` / `100%` thresholds** | Unit | `$100.00` Groceries budget; adds `$0.10 + $0.20 + $79.70` (`80.00%`), `$19.99` (`99.99%`), `$0.01` (`100.00%`). Asserts `WARNING` at `80%` and `99.99%`, `EXCEEDED` at `100%`. | IEEE-754 float drift (`0.1 + 0.2 !== 0.3`, `79.99999999999999%` missing `>= 80%`) and `>` vs `>=` off-by-one errors at `100%`. |
| **Edge Case 2: Refunds & UTC month-boundary isolation** | Unit | `$100.00` Dining budget for `2026-12`; adds `$120` on `2026-11-30T23:59:59Z`, `$110` on `2026-12-01T00:00:00Z` (`EXCEEDED`), `-$40` refund (`OK` at `70%`), and `-$100` credit (`0%` clamped). | Month-end UTC leakage into adjacent months, refunds inflating spend or failing to downgrade alerts, and negative `%` utilization. |
| **Edge Case 3: Keyword precedence, normalization & `$0` budget** | Unit | Tests `"UBER EATS *ORDER 123"` -> `Dining`, explicit `"  groceries  "` override -> `Groceries`, blank merchant -> `Uncategorized`, and `limitCents: 0` with `0` vs `500` spent. | Substring collisions (`"Uber Eats"` -> `Transport`), duplicate category buckets from casing/spaces, and `0 / 0 = NaN` division-by-zero crashes. |
| **API Route: `POST /expenses`** | Integration | Starts `createApp()` on `127.0.0.1:0` with a fresh store per test; seeds `$50` `Dining` budget; posts `"Uber Eats"` `$42.50`; asserts `201`, `Dining`, `4250` cents, `WARNING` (`85%`), and persisted `GET /budgets/2026-12/alerts`; also tests `400` on invalid payload. | HTTP-to-domain unit mismatch (dollars vs cents), route failing to persist or return `budgetAlert`, and invalid payloads returning `500` or mutating state. |

## Design Decisions

1. **Integer Cents & Basis Points:** All monetary values are stored and evaluated as integer cents, and threshold percentages are computed in integer basis points (`x10000`) to eliminate floating-point rounding bugs at `80%` and `100%`.
2. **Dependency Injection for Test Isolation:** `createApp(store)` accepts an in-memory store so integration tests run against a real `node:http` socket on an ephemeral port (`127.0.0.1:0`) while resetting state cleanly in `beforeEach` without restarting the server.
3. **Zero-Dependency `node:test`:** Using Node's native test runner keeps tests fast, deterministic, and runnable offline without `node_modules` bloat.
4. **Unit vs. Integration Boundary:** Pure business rules and edge-case permutations live in fast unit tests; the integration test focuses on HTTP wiring, JSON parsing, status codes, and end-to-end persistence.
