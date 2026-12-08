import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const OPCODE = {
  CONTINUATION: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa
};

function encodeFrame(opcode, payload = Buffer.alloc(0)) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  const len = data.length;

  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  return Buffer.concat([header, data]);
}

function tryDecodeFrame(buffer) {
  if (buffer.length < 2) return null;

  const firstByte = buffer[0];
  const secondByte = buffer[1];
  const fin = (firstByte & 0x80) !== 0;
  const opcode = firstByte & 0x0f;
  const masked = (secondByte & 0x80) !== 0;
  let payloadLen = secondByte & 0x7f;
  let offset = 2;

  if (payloadLen === 126) {
    if (buffer.length < offset + 2) return null;
    payloadLen = buffer.readUInt16BE(offset);
    offset += 2;
  } else if (payloadLen === 127) {
    if (buffer.length < offset + 8) return null;
    const bigLen = buffer.readBigUInt64BE(offset);
    if (bigLen > BigInt(1024 * 1024)) {
      throw new Error('WebSocket frame too large');
    }
    payloadLen = Number(bigLen);
    offset += 8;
  }

  const maskLen = masked ? 4 : 0;
  if (buffer.length < offset + maskLen + payloadLen) return null;

  let payload = buffer.subarray(offset + maskLen, offset + maskLen + payloadLen);
  if (masked) {
    const mask = buffer.subarray(offset, offset + 4);
    const unmasked = Buffer.allocUnsafe(payloadLen);
    for (let i = 0; i < payloadLen; i += 1) {
      unmasked[i] = payload[i] ^ mask[i % 4];
    }
    payload = unmasked;
  }

  return {
    fin,
    opcode,
    payload,
    bytesConsumed: offset + maskLen + payloadLen
  };
}

export class WebSocketConnection extends EventEmitter {
  constructor(socket, context = {}) {
    super();
    this.socket = socket;
    this.context = context;
    this.closed = false;
    this.isAlive = true;
    this._buffer = Buffer.alloc(0);
    this._fragments = [];

    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._markClosed(1006, 'Socket closed'));
    socket.on('error', (err) => {
      this.emit('error', err);
      this._markClosed(1006, 'Socket error');
    });
  }

  sendJson(obj) {
    if (this.closed || this.socket.destroyed) return false;
    const frame = encodeFrame(OPCODE.TEXT, Buffer.from(JSON.stringify(obj), 'utf8'));
    this.socket.write(frame);
    return true;
  }

  ping(data = Buffer.alloc(0)) {
    if (this.closed || this.socket.destroyed) return false;
    this.socket.write(encodeFrame(OPCODE.PING, data));
    return true;
  }

  close(code = 1000, reason = 'Normal closure') {
    if (this.closed) return;
    this.closed = true;
    if (!this.socket.destroyed) {
      const reasonBuf = Buffer.from(reason, 'utf8');
      const payload = Buffer.alloc(2 + reasonBuf.length);
      payload.writeUInt16BE(code, 0);
      reasonBuf.copy(payload, 2);
      try {
        this.socket.write(encodeFrame(OPCODE.CLOSE, payload));
        this.socket.end();
      } catch {
        this.socket.destroy();
      }
    }
    this.emit('close', { code, reason });
  }

  _markClosed(code, reason) {
    if (this.closed) return;
    this.closed = true;
    this.emit('close', { code, reason });
  }

  _onData(chunk) {
    this._buffer = Buffer.concat([this._buffer, chunk]);

    while (!this.closed) {
      let frame;
      try {
        frame = tryDecodeFrame(this._buffer);
      } catch {
        this.close(1009, 'Message too big');
        return;
      }
      if (!frame) break;

      this._buffer = this._buffer.subarray(frame.bytesConsumed);
      this._handleFrame(frame);
    }
  }

  _handleFrame(frame) {
    switch (frame.opcode) {
      case OPCODE.TEXT:
      case OPCODE.CONTINUATION: {
        this._fragments.push(frame.payload);
        if (frame.fin) {
          const fullText = Buffer.concat(this._fragments).toString('utf8');
          this._fragments = [];
          this.emit('message', fullText);
        }
        break;
      }
      case OPCODE.PING: {
        if (!this.closed && !this.socket.destroyed) {
          this.socket.write(encodeFrame(OPCODE.PONG, frame.payload));
        }
        break;
      }
      case OPCODE.PONG: {
        this.isAlive = true;
        this.emit('pong');
        break;
      }
      case OPCODE.CLOSE: {
        let code = 1000;
        let reason = '';
        if (frame.payload.length >= 2) {
          code = frame.payload.readUInt16BE(0);
          reason = frame.payload.subarray(2).toString('utf8');
        }
        this.close(code, reason);
        break;
      }
      default:
        this.close(1003, 'Unsupported opcode');
    }
  }
}

/**
 * Minimal RFC 6455 WebSocket server attached to an existing Node HTTP server.
 */
export class WebSocketServer extends EventEmitter {
  constructor({ path = '/ws', authenticate, heartbeatIntervalMs = 15000 } = {}) {
    super();
    this.path = path;
    this.authenticate = authenticate;
    this.heartbeatIntervalMs = heartbeatIntervalMs;
    this.connections = new Set();
    this._heartbeatTimer = null;
  }

  attach(httpServer) {
    httpServer.on('upgrade', (req, socket, head) => {
      void head;
      this._handleUpgrade(req, socket);
    });

    if (this.heartbeatIntervalMs > 0) {
      this._heartbeatTimer = setInterval(() => this._runHeartbeat(), this.heartbeatIntervalMs);
      this._heartbeatTimer.unref?.();
    }
  }

  closeAll() {
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
    for (const conn of this.connections) {
      conn.close(1001, 'Server shutting down');
    }
    this.connections.clear();
  }

  _runHeartbeat() {
    for (const conn of this.connections) {
      if (!conn.isAlive) {
        conn.close(1001, 'Heartbeat timeout');
        this.connections.delete(conn);
        continue;
      }
      conn.isAlive = false;
      conn.ping();
    }
  }

  _handleUpgrade(req, socket) {
    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', 'http://localhost').pathname;
    } catch {
      this._rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }

    if (pathname !== this.path) {
      this._rejectUpgrade(socket, 404, 'Not Found');
      return;
    }

    const wsKey = req.headers['sec-websocket-key'];
    const upgradeHeader = String(req.headers.upgrade || '').toLowerCase();
    if (!wsKey || upgradeHeader !== 'websocket') {
      this._rejectUpgrade(socket, 400, 'Invalid WebSocket Upgrade');
      return;
    }

    let authContext = {};
    if (this.authenticate) {
      const result = this.authenticate(req);
      if (!result || !result.ok) {
        const status = result?.status ?? 401;
        const message = result?.message ?? 'Unauthorized';
        this._rejectUpgrade(socket, status, message);
        return;
      }
      authContext = result.context ?? {};
    }

    const acceptKey = crypto
      .createHash('sha1')
      .update(`${wsKey}${WS_GUID}`)
      .digest('base64');

    const headers = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey}`,
      '',
      ''
    ].join('\r\n');

    socket.write(headers);
    const conn = new WebSocketConnection(socket, authContext);
    this.connections.add(conn);
    conn.on('close', () => {
      this.connections.delete(conn);
    });
    this.emit('connection', conn, req);
  }

  _rejectUpgrade(socket, status, message) {
    const body = JSON.stringify({ error: message });
    socket.write(
      `HTTP/1.1 ${status} ${message}\r\n` +
        'Content-Type: application/json\r\n' +
        `Content-Length: ${Buffer.byteLength(body)}\r\n` +
        'Connection: close\r\n\r\n' +
        body
    );
    socket.destroy();
  }
}
