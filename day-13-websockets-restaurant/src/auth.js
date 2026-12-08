import crypto from 'node:crypto';

const VALID_ROLES = new Set(['diner', 'host']);
const MIN_SECRET_LENGTH = 16;

export function assertAuthSecret(secret) {
  if (typeof secret !== 'string' || secret.length < MIN_SECRET_LENGTH) {
    throw new Error(`RESERVATION_AUTH_SECRET must be at least ${MIN_SECRET_LENGTH} characters`);
  }
}

function toBase64Url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function fromBase64Url(str) {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  return Buffer.from(padded + '='.repeat(padLen), 'base64');
}

/**
 * Signs an HMAC-SHA256 bearer token for diner or host authentication.
 */
export function signToken(payload, secret, { nowSeconds = Math.floor(Date.now() / 1000), ttlSeconds = 3600 } = {}) {
  assertAuthSecret(secret);
  if (!payload || typeof payload.sub !== 'string' || payload.sub.length === 0) {
    throw new Error('Token payload requires non-empty sub');
  }
  const role = payload.role ?? 'diner';
  if (!VALID_ROLES.has(role)) {
    throw new Error(`Invalid role: ${role}`);
  }

  const claims = {
    sub: payload.sub,
    role,
    iat: nowSeconds,
    exp: payload.exp ?? nowSeconds + ttlSeconds
  };

  const body = toBase64Url(JSON.stringify(claims));
  const sig = toBase64Url(crypto.createHmac('sha256', secret).update(body).digest());
  return `${body}.${sig}`;
}

/**
 * Verifies an HMAC-SHA256 bearer token and enforces expiration.
 */
export function verifyToken(token, secret, { nowSeconds = Math.floor(Date.now() / 1000) } = {}) {
  assertAuthSecret(secret);
  if (typeof token !== 'string' || !token.includes('.')) {
    return { valid: false, reason: 'MALFORMED_TOKEN' };
  }
  const parts = token.split('.');
  if (parts.length !== 2) {
    return { valid: false, reason: 'MALFORMED_TOKEN' };
  }

  const [body, sig] = parts;
  const expectedSig = toBase64Url(crypto.createHmac('sha256', secret).update(body).digest());

  const sigBuf = Buffer.from(sig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return { valid: false, reason: 'INVALID_SIGNATURE' };
  }

  let claims;
  try {
    claims = JSON.parse(fromBase64Url(body).toString('utf8'));
  } catch {
    return { valid: false, reason: 'INVALID_PAYLOAD' };
  }

  if (
    !claims ||
    typeof claims.sub !== 'string' ||
    claims.sub.length === 0 ||
    !VALID_ROLES.has(claims.role) ||
    typeof claims.exp !== 'number'
  ) {
    return { valid: false, reason: 'INVALID_CLAIMS' };
  }

  if (nowSeconds >= claims.exp) {
    return { valid: false, reason: 'TOKEN_EXPIRED' };
  }

  return { valid: true, claims };
}

/**
 * Extracts a bearer token from an Authorization header or ?token= query parameter.
 */
export function extractTokenFromRequest(req) {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token.length > 0) return token;
  }

  try {
    const url = new URL(req.url || '/', 'http://localhost');
    const queryToken = url.searchParams.get('token');
    if (queryToken && queryToken.trim().length > 0) {
      return queryToken.trim();
    }
  } catch {
    return null;
  }

  return null;
}
