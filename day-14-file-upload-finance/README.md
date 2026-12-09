# Day 14 – File Upload & Storage (Personal Finance Tracker)

Safe file upload and isolated storage service for a **personal finance tracker** supporting **expense categorization** and **monthly budget alerts**.

It handles two finance-specific upload workflows:
1. **Receipt uploads (`purpose=receipt`)** — JPEG, PNG, WebP, or PDF receipts (max 5 MiB) attached to an authenticated user's expense.
2. **Bank statement imports (`purpose=statement`)** — UTF-8 CSV statements (max 2 MiB) that validate schema, auto-categorize transactions (`groceries`, `dining`, `utilities`, `transport`, `other`), and evaluate monthly budget alerts (`WARNING` at >= 80%, `EXCEEDED` at >= 100%).

---

## Safe File Upload Flow Diagram

```mermaid
flowchart TD
    A[Client: POST /api/files?purpose=...&expenseId=...] --> B{Authenticate Bearer Token}
    B -- Invalid/Missing --> B1[401 Unauthorized]
    B -- Valid User --> C{Validate Purpose & Expense Ownership}
    C -- Unknown Purpose --> C1[400 ValidationError]
    C -- Expense Owned by Another User --> C2[403 Forbidden]
    C -- OK --> D[Read Bounded Multipart Body\nmaxBytes + 64 KiB overhead]
    D -- Exceeds Limit --> D1[413 Payload Too Large]
    D -- Within Limit --> E[Stage Bytes in Isolated Quarantine\nstorage/quarantine/<uuid>.tmp mode 0600]
    E --> F{Validate Content\nMagic Bytes or UTF-8 CSV}
    F -- Spoofed / Disallowed / Malformed CSV --> F1[415 / 422 Error\nUnlink Quarantine File]
    F -- Valid --> G[Generate Non-User-Controlled Key\n<ownerId>/<purpose>/<yyyy-mm>/<uuid>.<ext>]
    G --> H[Promote Atomically to Vault\nstorage/vault/<storageKey>]
    H --> I{Persist File Metadata}
    I -- DB/Metadata Failure --> I1[Compensating Rollback:\nDelete Vault Blob + Unlink Quarantine\n500 Internal Error]
    I -- Saved --> J{Apply Finance Side Effects}
    J -- receipt --> J1[Attach fileId to Expense]
    J -- statement --> J2[Auto-Categorize Rows &\nEvaluate Monthly Budget Alerts]
    J1 --> K[Always Unlink Quarantine Temp File\nReturn 201 Created]
    J2 --> K
```

---

## Setup & Run

Zero external npm dependencies — uses built-in Node.js (`>= 20`) modules (`node:http`, `node:crypto`, `node:fs/promises`, `node:test`).

```bash
cd day-14-file-upload-finance
npm test
npm start
```

### Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `3014` | HTTP server port |
| `STORAGE_ROOT` | `./storage` | Root directory containing `quarantine/` and `vault/` |
| `AUTH_SECRET` | `dev-finance-secret-change-in-prod` | HMAC-SHA256 secret for Bearer tokens |

On startup, `npm start` prints a demo Bearer token for `user_alice` to test endpoints locally.

---

## Key Design Decisions

1. **Purpose-Scoped Type & Size Validation (`src/fileValidator.js`, `src/multipart.js`)**
   - Enforces strict byte caps while reading the request stream (`5 MiB` for `receipt`, `2 MiB` for `statement` + `64 KiB` multipart overhead) to fail fast with `413 Payload Too Large` before buffering oversized payloads.
   - Never trusts `Content-Type` headers or filename extensions. Receipts are verified by **magic bytes** (`JPEG`, `PNG`, `WebP`, `PDF`), and statements are verified as valid **UTF-8 text** free of NUL/control bytes and conforming to the required CSV columns (`date`, `description`, `category`, `amount`).

2. **Non-User-Controlled Storage Names (`src/storage.js`)**
   - Uploaded blobs are stored under server-generated keys: `<ownerId>/<purpose>/<yyyy-mm>/<uuid>.<canonicalExt>`, using `crypto.randomUUID()` and the canonical extension derived from validation.
   - The user-supplied filename is sanitized (`sanitizeOriginalName`) and kept strictly for display metadata and `Content-Disposition` headers—never used in filesystem paths.

3. **Storage Separation & Path Traversal Protection (`src/storage.js`)**
   - Incoming uploads are staged in `storage/quarantine/` with `0o600` permissions and only promoted to `storage/vault/` after all validation succeeds.
   - Storage lives outside any static/web root, and `resolveSafePath` normalizes and verifies every path stays within its target root directory.

4. **Authentication, Ownership Checks & Safe Downloads (`src/auth.js`, `src/app.js`)**
   - Every `/api/*` endpoint requires an HMAC-SHA256 Bearer token verified with `crypto.timingSafeEqual`.
   - File metadata, downloads, deletes, and receipt-to-expense attachments check `record.ownerId === user.id` (`403 Forbidden` on mismatch) to prevent IDOR.
   - Downloads set `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, and `Cache-Control: private, no-store` to prevent inline script execution or shared caching of sensitive financial documents.

5. **Failure Handling & Rollback (`src/app.js`)**
   - A `try ... finally` block guarantees quarantine temp files are always unlinked, even on validation or parsing errors.
   - If metadata persistence fails after vault promotion, a compensating rollback deletes the promoted vault blob so no orphan files remain.
   - Structured `AppError` responses (`400`, `401`, `403`, `404`, `413`, `415`, `422`, `500`) never expose stack traces or internal filesystem paths.

---

## API Endpoints

| Method & Path | Description |
| :--- | :--- |
| `GET /health` | Service health check |
| `POST /api/expenses` | Create a categorized expense |
| `GET /api/expenses` | List authenticated user's expenses |
| `PUT /api/budgets` | Set monthly budget limit for a category |
| `GET /api/budgets/alerts?month=YYYY-MM` | Evaluate monthly budget utilization and alerts |
| `POST /api/files?purpose=receipt&expenseId=...` | Upload & attach a receipt (`JPEG`/`PNG`/`WebP`/`PDF`) |
| `POST /api/files?purpose=statement` | Upload a CSV statement, categorize rows, and return budget alerts |
| `GET /api/files/:fileId/meta` | Fetch file metadata (owner-only) |
| `GET /api/files/:fileId` | Download file with safe headers (owner-only) |
| `DELETE /api/files/:fileId` | Delete file from vault and metadata store (owner-only) |
