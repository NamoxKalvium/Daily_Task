import crypto from "node:crypto";
import { UnauthorizedError } from "./errors.js";

const DEFAULT_SECRET = process.env.AUTH_SECRET || "dev-finance-secret-change-in-prod";

/**
 * Signs a user payload into a compact HMAC-SHA256 token.
 * Format: base64url(payload).base64url(hmac)
 */
export function signToken(user, secret = DEFAULT_SECRET) {
  if (!user || !user.id) {
    throw new Error("User object with id is required");
  }
  const payload = Buffer.from(
    JSON.stringify({ id: String(user.id), email: user.email || null }),
    "utf8"
  ).toString("base64url");

  const sig = crypto
    .createHmac("sha256", secret)
    .update(payload)
    .digest("base64url");

  return `${payload}.${sig}`;
}

/**
 * Verifies a Bearer token using constant-time comparison.
 */
export function verifyToken(token, secret = DEFAULT_SECRET) {
  if (typeof token !== "string" || !token.includes(".")) {
    throw new UnauthorizedError("Invalid authentication token");
  }
  const parts = token.split(".");
  if (parts.length !== 2) {
    throw new UnauthorizedError("Invalid authentication token");
  }
  const [payload, providedSig] = parts;
  const expectedSig = crypto
    .createHmac("sha256", secret)
    .update(payload)
    .digest("base64url");

  const providedBuf = Buffer.from(providedSig, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");

  if (
    providedBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(providedBuf, expectedBuf)
  ) {
    throw new UnauthorizedError("Invalid authentication token");
  }

  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!parsed || typeof parsed.id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(parsed.id)) {
      throw new UnauthorizedError("Invalid user identity in token");
    }
    return { id: parsed.id, email: parsed.email || null };
  } catch (err) {
    if (err instanceof UnauthorizedError) throw err;
    throw new UnauthorizedError("Malformed authentication token");
  }
}

/**
 * Extracts and verifies the authenticated user from the Authorization header.
 */
export function authenticateRequest(req, secret = DEFAULT_SECRET) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) {
    throw new UnauthorizedError("Missing or invalid Authorization header");
  }
  const token = header.slice("Bearer ".length).trim();
  return verifyToken(token, secret);
}
