import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createApp } from "../src/app.js";
import { signToken } from "../src/auth.js";
import { MetadataStore } from "../src/financeService.js";
import { IsolatedFileStorage } from "../src/storage.js";

const PNG_MAGIC = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const PDF_MAGIC = Buffer.from("%PDF-1.7\n%test-pdf-content\n", "utf8");

function buildMultipartBody({ filename, contentType = "application/octet-stream", data }) {
  const boundary = "----TestBoundary12345";
  const header = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: ${contentType}\r\n\r\n`,
    "utf8"
  );
  const footer = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
  return {
    boundary,
    body: Buffer.concat([header, data, footer]),
  };
}

async function listFilesRecursive(dir) {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const files = [];
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        files.push(...(await listFilesRecursive(full)));
      } else {
        files.push(full);
      }
    }
    return files;
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
}

describe("Personal Finance File Upload & Storage", () => {
  let tmpDir;
  let server;
  let baseUrl;
  let aliceToken;
  let bobToken;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "day14-finance-"));
    const app = createApp({ storageRoot: tmpDir });
    server = app.server;
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
    aliceToken = signToken({ id: "user_alice", email: "alice@example.com" });
    bobToken = signToken({ id: "user_bob", email: "bob@example.com" });
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("uploads a valid PNG receipt, attaches it to an expense, and downloads with safe headers", async () => {
    const expRes = await fetch(`${baseUrl}/api/expenses`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${aliceToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        date: "2026-12-05",
        description: "Trader Joe's Market",
        category: "groceries",
        amount: 84.5,
      }),
    });
    assert.equal(expRes.status, 201);
    const { expense } = await expRes.json();

    const { boundary, body } = buildMultipartBody({
      filename: "../../evil/../../receipt<script>.png",
      contentType: "image/png",
      data: PNG_MAGIC,
    });

    const uploadRes = await fetch(
      `${baseUrl}/api/files?purpose=receipt&expenseId=${expense.id}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${aliceToken}`,
          "Content-Type": `multipart/form-data; boundary=${boundary}`,
        },
        body,
      }
    );
    assert.equal(uploadRes.status, 201);
    const uploaded = await uploadRes.json();

    assert.ok(uploaded.file.fileId.startsWith("file_"));
    assert.equal(uploaded.file.mimeType, "image/png");
    assert.equal(uploaded.file.expenseId, expense.id);
    assert.equal(uploaded.expense.receiptFileId, uploaded.file.fileId);
    // Original name is sanitized and never contains path traversal
    assert.ok(!uploaded.file.originalName.includes(".."));
    assert.ok(!uploaded.file.originalName.includes("/"));
    assert.ok(!uploaded.file.originalName.includes("<"));

    // Quarantine must be empty; vault must contain exactly 1 server-named file
    const quarantineFiles = await listFilesRecursive(path.join(tmpDir, "quarantine"));
    const vaultFiles = await listFilesRecursive(path.join(tmpDir, "vault"));
    assert.equal(quarantineFiles.length, 0);
    assert.equal(vaultFiles.length, 1);
    assert.ok(vaultFiles[0].includes(`${path.sep}user_alice${path.sep}receipt${path.sep}`));
    assert.ok(vaultFiles[0].endsWith(".png"));

    // Authenticated download returns safe headers
    const dlRes = await fetch(`${baseUrl}/api/files/${uploaded.file.fileId}`, {
      headers: { Authorization: `Bearer ${aliceToken}` },
    });
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(dlRes.headers.get("cache-control"), "private, no-store");
    assert.match(dlRes.headers.get("content-disposition"), /^attachment; filename="/);
    const dlBytes = Buffer.from(await dlRes.arrayBuffer());
    assert.deepEqual(dlBytes, PNG_MAGIC);
  });

  it("rejects spoofed MIME type using magic-byte inspection and cleans quarantine", async () => {
    const fakePng = Buffer.from("<script>alert('xss')</script>", "utf8");
    const { boundary, body } = buildMultipartBody({
      filename: "malicious.png",
      contentType: "image/png",
      data: fakePng,
    });

    const res = await fetch(`${baseUrl}/api/files?purpose=receipt`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${aliceToken}`,
        "Content-Type": `multipart/form-data; boundary=${boundary}`,
      },
      body,
    });

    assert.equal(res.status, 415);
    const payload = await res.json();
    assert.equal(payload.error.code, "UNSUPPORTED_MEDIA_TYPE");

    assert.equal((await listFilesRecursive(path.join(tmpDir, "quarantine"))).length, 0);
    assert.equal((await listFilesRecursive(path.join(tmpDir, "vault"))).length, 0);
  });

  it("rejects files exceeding purpose size limits (413 Payload Too Large)", async () => {
    // Statement limit is 2 MiB
    const oversizedCsv = Buffer.alloc(2 * 1024 * 1024 + 10, "a");
    const { boundary, body } = buildMultipartBody({
      filename: "huge.csv",
      contentType: "text/csv",
      data: oversizedCsv,
    });

    const res = await fetch(`${baseUrl}/api/files?purpose=statement`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${aliceToken}`,
        "Content-Type": `multipart/form-data; boundary=${boundary}`,
      },
      body,
    });

    assert.equal(res.status, 413);
    assert.equal((await listFilesRecursive(path.join(tmpDir, "quarantine"))).length, 0);
  });

  it("enforces authentication and ownership checks (prevents IDOR)", async () => {
    const { boundary, body } = buildMultipartBody({
      filename: "receipt.pdf",
      contentType: "application/pdf",
      data: PDF_MAGIC,
    });

    // Unauthenticated upload -> 401
    const unauthRes = await fetch(`${baseUrl}/api/files?purpose=receipt`, {
      method: "POST",
      headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
      body,
    });
    assert.equal(unauthRes.status, 401);

    // Alice uploads a receipt
    const uploadRes = await fetch(`${baseUrl}/api/files?purpose=receipt`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${aliceToken}`,
        "Content-Type": `multipart/form-data; boundary=${boundary}`,
      },
      body,
    });
    assert.equal(uploadRes.status, 201);
    const { file } = await uploadRes.json();

    // Bob cannot view metadata, download, or delete Alice's file -> 403
    const bobMeta = await fetch(`${baseUrl}/api/files/${file.fileId}/meta`, {
      headers: { Authorization: `Bearer ${bobToken}` },
    });
    assert.equal(bobMeta.status, 403);

    const bobDownload = await fetch(`${baseUrl}/api/files/${file.fileId}`, {
      headers: { Authorization: `Bearer ${bobToken}` },
    });
    assert.equal(bobDownload.status, 403);

    const bobDelete = await fetch(`${baseUrl}/api/files/${file.fileId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${bobToken}` },
    });
    assert.equal(bobDelete.status, 403);

    // Alice can delete her own file
    const aliceDelete = await fetch(`${baseUrl}/api/files/${file.fileId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${aliceToken}` },
    });
    assert.equal(aliceDelete.status, 200);
    assert.equal((await listFilesRecursive(path.join(tmpDir, "vault"))).length, 0);
  });

  it("imports a CSV statement, auto-categorizes expenses, and triggers monthly budget alerts", async () => {
    const csvContent = [
      "date,description,category,amount",
      "2026-12-01,Whole Foods Market,auto,420.00",
      "2026-12-03,Blue Bottle Coffee,uncategorized,260.00",
    ].join("\n");

    const { boundary, body } = buildMultipartBody({
      filename: "december-statement.csv",
      contentType: "text/csv",
      data: Buffer.from(csvContent, "utf8"),
    });

    const res = await fetch(`${baseUrl}/api/files?purpose=statement`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${aliceToken}`,
        "Content-Type": `multipart/form-data; boundary=${boundary}`,
      },
      body,
    });

    assert.equal(res.status, 201);
    const data = await res.json();
    assert.equal(data.statementImport.importedCount, 2);

    const decAlerts = data.statementImport.alertsByMonth["2026-12"].alerts;
    // groceries: 420 / 500 = 84% (WARNING); dining: 260 / 250 = 104% (EXCEEDED)
    const groceriesAlert = decAlerts.find((a) => a.category === "groceries");
    const diningAlert = decAlerts.find((a) => a.category === "dining");
    assert.equal(groceriesAlert.severity, "WARNING");
    assert.equal(diningAlert.severity, "EXCEEDED");
  });

  it("rejects malformed CSV statements and leaves storage and expenses clean", async () => {
    const badCsv = [
      "date,description,category,amount",
      "2026-12-01,Bad Row,groceries,-50.00",
    ].join("\n");

    const { boundary, body } = buildMultipartBody({
      filename: "bad.csv",
      contentType: "text/csv",
      data: Buffer.from(badCsv, "utf8"),
    });

    const res = await fetch(`${baseUrl}/api/files?purpose=statement`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${aliceToken}`,
        "Content-Type": `multipart/form-data; boundary=${boundary}`,
      },
      body,
    });

    assert.equal(res.status, 422);
    assert.equal((await listFilesRecursive(path.join(tmpDir, "quarantine"))).length, 0);
    assert.equal((await listFilesRecursive(path.join(tmpDir, "vault"))).length, 0);
  });

  it("rolls back promoted vault file if metadata persistence fails", async () => {
    const failingMetaStore = new MetadataStore({ simulateSaveFailure: true });
    const rollbackTmp = await fs.mkdtemp(path.join(os.tmpdir(), "day14-rollback-"));
    const rollbackApp = createApp({
      storageRoot: rollbackTmp,
      metadataStore: failingMetaStore,
    });

    await new Promise((resolve) => rollbackApp.server.listen(0, "127.0.0.1", resolve));
    const port = rollbackApp.server.address().port;

    try {
      const { boundary, body } = buildMultipartBody({
        filename: "receipt.jpg",
        contentType: "image/jpeg",
        data: JPEG_MAGIC,
      });

      const res = await fetch(`http://127.0.0.1:${port}/api/files?purpose=receipt`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${aliceToken}`,
          "Content-Type": `multipart/form-data; boundary=${boundary}`,
        },
        body,
      });

      assert.equal(res.status, 500);
      assert.equal((await listFilesRecursive(path.join(rollbackTmp, "quarantine"))).length, 0);
      assert.equal((await listFilesRecursive(path.join(rollbackTmp, "vault"))).length, 0);
    } finally {
      await new Promise((resolve) => rollbackApp.server.close(resolve));
      await fs.rm(rollbackTmp, { recursive: true, force: true });
    }
  });

  it("blocks path traversal in storage.resolveSafePath", () => {
    const storage = new IsolatedFileStorage(tmpDir);
    assert.throws(
      () => storage.resolveSafePath(storage.vaultDir, "../../etc/passwd"),
      /Path traversal attempt blocked/
    );
  });
});
