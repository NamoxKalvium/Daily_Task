import net from 'node:net';

/**
 * In-memory Redis-compatible client for zero-dependency local runs and tests.
 * Supports GET, SET (with EX seconds), DEL, TTL, FLUSHALL, and fault injection.
 */
export class InMemoryRedisClient {
  constructor() {
    this.store = new Map();
    this.stats = { gets: 0, sets: 0, dels: 0 };
    this.simulateError = false;
  }

  _assertHealthy() {
    if (this.simulateError) {
      throw new Error('ECONNREFUSED: simulated Redis outage');
    }
  }

  _evictIfExpired(key) {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && Date.now() >= entry.expiresAt) {
      this.store.delete(key);
      return null;
    }
    return entry;
  }

  async get(key) {
    this._assertHealthy();
    this.stats.gets += 1;
    const entry = this._evictIfExpired(key);
    return entry ? entry.value : null;
  }

  async set(key, value, options = {}) {
    this._assertHealthy();
    this.stats.sets += 1;
    const ttlSeconds = typeof options.EX === 'number' ? options.EX : null;
    const expiresAt = ttlSeconds !== null ? Date.now() + ttlSeconds * 1000 : null;
    this.store.set(key, { value: String(value), expiresAt });
    return 'OK';
  }

  async del(key) {
    this._assertHealthy();
    this.stats.dels += 1;
    return this.store.delete(key) ? 1 : 0;
  }

  async ttl(key) {
    this._assertHealthy();
    const entry = this._evictIfExpired(key);
    if (!entry) return -2;
    if (entry.expiresAt === null) return -1;
    return Math.max(0, Math.ceil((entry.expiresAt - Date.now()) / 1000));
  }

  async flushAll() {
    this._assertHealthy();
    this.store.clear();
    return 'OK';
  }

  async quit() {
    return 'OK';
  }
}

/**
 * Minimal zero-dependency RESP2 TCP client for connecting to a real Redis server
 * when REDIS_URL (e.g. redis://127.0.0.1:6379) is configured.
 */
export class RespRedisClient {
  constructor(url = 'redis://127.0.0.1:6379') {
    const parsed = new URL(url);
    this.host = parsed.hostname || '127.0.0.1';
    this.port = Number(parsed.port || 6379);
  }

  _sendCommand(args) {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: this.host, port: this.port });
      let buffer = Buffer.alloc(0);

      const encodeCommand = (parts) => {
        const chunks = [`*${parts.length}\r\n`];
        for (const part of parts) {
          const str = String(part);
          chunks.push(`$${Buffer.byteLength(str)}\r\n${str}\r\n`);
        }
        return chunks.join('');
      };

      socket.on('connect', () => {
        socket.write(encodeCommand(args));
      });

      socket.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        const parsed = tryParseResp(buffer);
        if (parsed.done) {
          socket.end();
          if (parsed.error) reject(new Error(parsed.error));
          else resolve(parsed.value);
        }
      });

      socket.on('error', (err) => {
        reject(err);
      });
    });
  }

  get(key) {
    return this._sendCommand(['GET', key]);
  }

  set(key, value, options = {}) {
    if (typeof options.EX === 'number') {
      return this._sendCommand(['SET', key, value, 'EX', Math.max(1, Math.round(options.EX))]);
    }
    return this._sendCommand(['SET', key, value]);
  }

  del(key) {
    return this._sendCommand(['DEL', key]);
  }

  ttl(key) {
    return this._sendCommand(['TTL', key]);
  }

  flushAll() {
    return this._sendCommand(['FLUSHALL']);
  }

  async quit() {
    return 'OK';
  }
}

function tryParseResp(buf) {
  const text = buf.toString('utf8');
  const firstCrlf = text.indexOf('\r\n');
  if (firstCrlf === -1) return { done: false };

  const prefix = text[0];
  const header = text.slice(1, firstCrlf);

  if (prefix === '+') return { done: true, value: header };
  if (prefix === '-') return { done: true, error: header };
  if (prefix === ':') return { done: true, value: Number(header) };
  if (prefix === '$') {
    const len = Number(header);
    if (len === -1) return { done: true, value: null };
    const start = firstCrlf + 2;
    const end = start + len;
    if (buf.length < end + 2) return { done: false };
    return { done: true, value: buf.subarray(start, end).toString('utf8') };
  }
  return { done: true, error: `Unsupported RESP type: ${prefix}` };
}

export function createRedisClient() {
  if (process.env.REDIS_URL) {
    return new RespRedisClient(process.env.REDIS_URL);
  }
  return new InMemoryRedisClient();
}
