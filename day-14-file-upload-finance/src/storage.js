import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { NotFoundError, ValidationError } from "./errors.js";

export class IsolatedFileStorage {
  /**
   * @param {string} storageRoot - Absolute path outside web root / source tree.
   */
  constructor(storageRoot) {
    this.storageRoot = path.resolve(storageRoot);
    this.quarantineDir = path.join(this.storageRoot, "quarantine");
    this.vaultDir = path.join(this.storageRoot, "vault");
  }

  async init() {
    await fs.mkdir(this.quarantineDir, { recursive: true });
    await fs.mkdir(this.vaultDir, { recursive: true });
  }

  /**
   * Generates a non-user-controlled storage key:
   *   <ownerId>/<purpose>/<yyyy-mm>/<uuid>.<canonicalExt>
   */
  generateStorageKey({ ownerId, purpose, ext, now = new Date() }) {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(ownerId)) {
      throw new ValidationError("Invalid owner identifier");
    }
    if (!/^[a-z0-9]{1,10}$/.test(ext)) {
      throw new ValidationError("Invalid canonical extension");
    }
    const yyyyMm = now.toISOString().slice(0, 7);
    const fileUuid = crypto.randomUUID();
    return path.posix.join(ownerId, purpose, yyyyMm, `${fileUuid}.${ext}`);
  }

  /**
   * Resolves a relative key inside a root directory, guarding against path traversal.
   */
  resolveSafePath(rootDir, relativeKey) {
    const normalizedRoot = path.resolve(rootDir);
    const resolved = path.resolve(normalizedRoot, relativeKey);
    if (resolved !== normalizedRoot && !resolved.startsWith(normalizedRoot + path.sep)) {
      throw new ValidationError("Path traversal attempt blocked");
    }
    return resolved;
  }

  /**
   * Writes validated/bounded bytes into quarantine with a random UUID temp name.
   * Returns { tempPath, sha256, sizeBytes }.
   */
  async stageInQuarantine(buffer) {
    await this.init();
    const tempName = `${crypto.randomUUID()}.tmp`;
    const tempPath = this.resolveSafePath(this.quarantineDir, tempName);
    const sha256 = crypto.createHash("sha256").update(buffer).digest("hex");

    await fs.writeFile(tempPath, buffer, { mode: 0o600 });
    return {
      tempPath,
      sha256,
      sizeBytes: buffer.length,
    };
  }

  /**
   * Atomically promotes a file from quarantine into isolated vault storage.
   */
  async promoteToVault(tempPath, storageKey) {
    const targetPath = this.resolveSafePath(this.vaultDir, storageKey);
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    try {
      await fs.rename(tempPath, targetPath);
    } catch (err) {
      if (err.code === "EXDEV") {
        await fs.copyFile(tempPath, targetPath);
        await this.unlinkQuietly(tempPath);
      } else {
        throw err;
      }
    }
    return targetPath;
  }

  /**
   * Reads a file from vault storage by its server-generated storageKey.
   */
  async readFromVault(storageKey) {
    const targetPath = this.resolveSafePath(this.vaultDir, storageKey);
    try {
      return await fs.readFile(targetPath);
    } catch (err) {
      if (err.code === "ENOENT") {
        throw new NotFoundError("Stored file blob not found");
      }
      throw err;
    }
  }

  /**
   * Deletes a file from vault storage (used for DELETE or compensating rollback).
   */
  async deleteFromVault(storageKey) {
    const targetPath = this.resolveSafePath(this.vaultDir, storageKey);
    await this.unlinkQuietly(targetPath);
  }

  async unlinkQuietly(filePath) {
    if (!filePath) return;
    try {
      await fs.unlink(filePath);
    } catch (err) {
      if (err.code !== "ENOENT") {
        // Best-effort cleanup
      }
    }
  }
}
