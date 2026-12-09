import crypto from "node:crypto";
import http from "node:http";
import path from "node:path";
import { authenticateRequest } from "./auth.js";
import { AppError, ForbiddenError, NotFoundError, ValidationError } from "./errors.js";
import {
  getPolicyForPurpose,
  sanitizeOriginalName,
  validateUploadedFile,
} from "./fileValidator.js";
import { FinanceStore, MetadataStore } from "./financeService.js";
import { parseMultipartFormData, readBoundedBody } from "./multipart.js";
import { IsolatedFileStorage } from "./storage.js";

const MULTIPART_OVERHEAD_BYTES = 64 * 1024;
const MAX_JSON_BYTES = 64 * 1024;

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function toPublicFileMeta(record) {
  return {
    fileId: record.fileId,
    ownerId: record.ownerId,
    purpose: record.purpose,
    expenseId: record.expenseId || null,
    originalName: record.originalName,
    mimeType: record.mimeType,
    sizeBytes: record.sizeBytes,
    sha256: record.sha256,
    createdAt: record.createdAt,
  };
}

async function readJsonBody(req) {
  const buf = await readBoundedBody(req, MAX_JSON_BYTES);
  if (buf.length === 0) return {};
  try {
    return JSON.parse(buf.toString("utf8"));
  } catch {
    throw new ValidationError("Invalid JSON request body");
  }
}

export function createApp({
  storageRoot = path.resolve(process.cwd(), "storage"),
  authSecret = process.env.AUTH_SECRET || "dev-finance-secret-change-in-prod",
  metadataStore = new MetadataStore(),
  financeStore = new FinanceStore(),
} = {}) {
  const storage = new IsolatedFileStorage(storageRoot);

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
      const pathname = url.pathname;
      const method = req.method || "GET";

      if (method === "GET" && pathname === "/health") {
        return sendJson(res, 200, { status: "ok", service: "personal-finance-upload" });
      }

      // All /api/* endpoints require authentication
      if (!pathname.startsWith("/api/")) {
        throw new NotFoundError("Endpoint not found");
      }

      const user = authenticateRequest(req, authSecret);

      // POST /api/expenses
      if (method === "POST" && pathname === "/api/expenses") {
        const body = await readJsonBody(req);
        const expense = financeStore.createExpense(user.id, body);
        return sendJson(res, 201, { expense });
      }

      // GET /api/expenses
      if (method === "GET" && pathname === "/api/expenses") {
        const items = [];
        for (const exp of financeStore.expenses.values()) {
          if (exp.ownerId === user.id) items.push({ ...exp });
        }
        return sendJson(res, 200, { expenses: items });
      }

      // PUT /api/budgets
      if (method === "PUT" && pathname === "/api/budgets") {
        const body = await readJsonBody(req);
        const budgets = financeStore.setBudget(user.id, body.category, body.monthlyLimit);
        return sendJson(res, 200, { budgets });
      }

      // GET /api/budgets/alerts?month=YYYY-MM
      if (method === "GET" && pathname === "/api/budgets/alerts") {
        const month = url.searchParams.get("month") || new Date().toISOString().slice(0, 7);
        const report = financeStore.evaluateMonthlyAlerts(user.id, month);
        return sendJson(res, 200, report);
      }

      // POST /api/files?purpose=receipt|statement&expenseId=...
      if (method === "POST" && pathname === "/api/files") {
        const purpose = url.searchParams.get("purpose");
        const expenseId = url.searchParams.get("expenseId");
        const policy = getPolicyForPurpose(purpose);

        if (purpose === "receipt" && expenseId) {
          financeStore.getExpenseForOwner(expenseId, user.id);
        }

        const rawBody = await readBoundedBody(req, policy.maxBytes + MULTIPART_OVERHEAD_BYTES);
        const { file } = parseMultipartFormData(rawBody, req.headers["content-type"]);

        // Stage incoming bytes in isolated quarantine first
        const staged = await storage.stageInQuarantine(file.data);
        let promotedKey = null;

        try {
          const validated = validateUploadedFile(file.data, purpose);
          const storageKey = storage.generateStorageKey({
            ownerId: user.id,
            purpose,
            ext: validated.ext,
          });
          const safeOriginalName = sanitizeOriginalName(file.filename, validated.ext);

          await storage.promoteToVault(staged.tempPath, storageKey);
          promotedKey = storageKey;

          const record = {
            fileId: `file_${crypto.randomUUID()}`,
            ownerId: user.id,
            purpose,
            expenseId: purpose === "receipt" && expenseId ? expenseId : null,
            originalName: safeOriginalName,
            mimeType: validated.mime,
            sizeBytes: staged.sizeBytes,
            sha256: staged.sha256,
            storageKey,
            createdAt: new Date().toISOString(),
          };

          try {
            await metadataStore.save(record);
          } catch (metaErr) {
            // Compensating rollback: never leave an orphan blob in vault without metadata
            await storage.deleteFromVault(promotedKey);
            throw metaErr;
          }

          let updatedExpense = null;
          let statementImport = null;

          if (purpose === "receipt" && expenseId) {
            updatedExpense = financeStore.attachReceipt(expenseId, user.id, record.fileId);
          } else if (purpose === "statement" && validated.parsedRows) {
            statementImport = financeStore.importStatementRows(
              user.id,
              validated.parsedRows,
              record.fileId
            );
          }

          return sendJson(res, 201, {
            file: toPublicFileMeta(record),
            expense: updatedExpense,
            statementImport,
          });
        } finally {
          // Ensure quarantine temp file is always removed on validation/processing errors
          await storage.unlinkQuietly(staged.tempPath);
        }
      }

      // GET /api/files/:fileId/meta
      const metaMatch = pathname.match(/^\/api\/files\/([a-zA-Z0-9_-]+)\/meta$/);
      if (method === "GET" && metaMatch) {
        const record = await metadataStore.getById(metaMatch[1]);
        if (!record) throw new NotFoundError("File not found");
        if (record.ownerId !== user.id) {
          throw new ForbiddenError("You do not have permission to access this file");
        }
        return sendJson(res, 200, { file: toPublicFileMeta(record) });
      }

      // GET /api/files/:fileId (authenticated download with safe headers)
      const fileMatch = pathname.match(/^\/api\/files\/([a-zA-Z0-9_-]+)$/);
      if (method === "GET" && fileMatch) {
        const record = await metadataStore.getById(fileMatch[1]);
        if (!record) throw new NotFoundError("File not found");
        if (record.ownerId !== user.id) {
          throw new ForbiddenError("You do not have permission to download this file");
        }

        const data = await storage.readFromVault(record.storageKey);
        res.writeHead(200, {
          "Content-Type": record.mimeType,
          "Content-Length": data.length,
          "Content-Disposition": `attachment; filename="${record.originalName}"`,
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "private, no-store",
        });
        res.end(data);
        return;
      }

      // DELETE /api/files/:fileId
      if (method === "DELETE" && fileMatch) {
        const record = await metadataStore.getById(fileMatch[1]);
        if (!record) throw new NotFoundError("File not found");
        if (record.ownerId !== user.id) {
          throw new ForbiddenError("You do not have permission to delete this file");
        }

        await storage.deleteFromVault(record.storageKey);
        await metadataStore.deleteById(record.fileId);
        return sendJson(res, 200, { deleted: true, fileId: record.fileId });
      }

      throw new NotFoundError("Endpoint not found");
    } catch (err) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (err instanceof AppError) {
        return sendJson(res, err.statusCode, {
          error: {
            code: err.code,
            message: err.message,
            ...(err.details ? { details: err.details } : {}),
          },
        });
      }
      // Never leak stack traces or filesystem paths
      return sendJson(res, 500, {
        error: {
          code: "INTERNAL_ERROR",
          message: "An unexpected error occurred",
        },
      });
    }
  });

  return { server, storage, metadataStore, financeStore };
}
