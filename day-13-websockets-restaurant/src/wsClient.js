import { EventEmitter } from 'node:events';

/**
 * Reconnecting WebSocket client for Restaurant Reservation realtime feeds.
 * Handles exponential backoff with jitter, lastSeq replay on reconnect,
 * eventId deduplication, and stale sequence filtering.
 */
export class ReservationRealtimeClient extends EventEmitter {
  constructor({
    url,
    WebSocketImpl = globalThis.WebSocket,
    baseDelayMs = 50,
    maxDelayMs = 2000,
    maxRetries = 10,
    maxSeenEventIds = 500,
    randomFn = Math.random
  }) {
    super();
    this.url = url;
    this.WebSocketImpl = WebSocketImpl;
    this.baseDelayMs = baseDelayMs;
    this.maxDelayMs = maxDelayMs;
    this.maxRetries = maxRetries;
    this.maxSeenEventIds = maxSeenEventIds;
    this.randomFn = randomFn;

    this.ws = null;
    this.intentionalClose = false;
    this.reconnectAttempts = 0;
    this._reconnectTimer = null;

    this.desiredChannels = new Set();
    this.lastSeqByChannel = new Map();
    this.seenEventIds = new Set();
    this.seenOrder = [];
    this.availabilityByDate = new Map();
    this.stats = {
      duplicatesDropped: 0,
      staleDropped: 0,
      reconnects: 0
    };
  }

  connect() {
    this.intentionalClose = false;
    return new Promise((resolve, reject) => {
      const ws = new this.WebSocketImpl(this.url);
      this.ws = ws;
      let settled = false;

      ws.addEventListener('open', () => {
        this.reconnectAttempts = 0;
        for (const channel of this.desiredChannels) {
          this._sendSubscribe(channel);
        }
        if (!settled) {
          settled = true;
          resolve();
        }
        this.emit('open');
      });

      ws.addEventListener('message', (event) => {
        this._handleMessage(event.data);
      });

      ws.addEventListener('error', (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
        if (this.listenerCount('error') > 0) {
          this.emit('error', err);
        }
      });

      ws.addEventListener('close', (event) => {
        this.emit('close', { code: event.code, reason: event.reason });
        if (!this.intentionalClose && event.code !== 1008) {
          this._scheduleReconnect();
        }
      });
    });
  }

  subscribe(channel) {
    this.desiredChannels.add(channel);
    if (this.ws && this.ws.readyState === this.WebSocketImpl.OPEN) {
      this._sendSubscribe(channel);
    }
  }

  unsubscribe(channel) {
    this.desiredChannels.delete(channel);
    if (this.ws && this.ws.readyState === this.WebSocketImpl.OPEN) {
      this.ws.send(JSON.stringify({ action: 'unsubscribe', channel }));
    }
  }

  close() {
    this.intentionalClose = true;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.close(1000, 'Client closing');
    }
  }

  /**
   * Exposed for testing stale/duplicate filtering directly.
   */
  ingestEnvelope(envelope) {
    if (!envelope || typeof envelope !== 'object') return false;

    if (envelope.eventId) {
      if (this.seenEventIds.has(envelope.eventId)) {
        this.stats.duplicatesDropped += 1;
        this.emit('dropped', { reason: 'DUPLICATE_EVENT_ID', envelope });
        return false;
      }
      this.seenEventIds.add(envelope.eventId);
      this.seenOrder.push(envelope.eventId);
      if (this.seenOrder.length > this.maxSeenEventIds) {
        const evicted = this.seenOrder.shift();
        this.seenEventIds.delete(evicted);
      }
    }

    const isSequenced =
      envelope.channel &&
      envelope.channel !== 'system' &&
      typeof envelope.seq === 'number' &&
      envelope.event !== 'replay.complete';

    if (isSequenced) {
      const prevSeq = this.lastSeqByChannel.has(envelope.channel)
        ? this.lastSeqByChannel.get(envelope.channel)
        : -1;
      const isStale =
        envelope.event === 'availability.snapshot'
          ? envelope.seq < prevSeq
          : envelope.seq <= prevSeq;
      if (isStale) {
        this.stats.staleDropped += 1;
        this.emit('dropped', { reason: 'STALE_SEQUENCE', envelope, prevSeq });
        return false;
      }
      this.lastSeqByChannel.set(envelope.channel, envelope.seq);
    }

    if (envelope.event === 'availability.snapshot') {
      this.availabilityByDate.set(envelope.payload.date, structuredClone(envelope.payload.slots));
    } else if (envelope.event === 'availability.updated') {
      const { date, slot, capacity, bookedSeats, remainingSeats, maxPartySizeAvailable, status } =
        envelope.payload;
      const dateSlots = this.availabilityByDate.get(date) ?? {};
      dateSlots[slot] = { capacity, bookedSeats, remainingSeats, maxPartySizeAvailable, status };
      this.availabilityByDate.set(date, dateSlots);
    }

    this.emit('event', envelope);
    this.emit(envelope.event, envelope);
    return true;
  }

  _sendSubscribe(channel) {
    const lastSeq = this.lastSeqByChannel.get(channel);
    const msg = { action: 'subscribe', channel };
    if (typeof lastSeq === 'number') {
      msg.lastSeq = lastSeq;
    }
    this.ws.send(JSON.stringify(msg));
  }

  _handleMessage(raw) {
    try {
      const envelope = JSON.parse(raw);
      this.ingestEnvelope(envelope);
    } catch (err) {
      this.emit('error', err);
    }
  }

  _computeBackoffMs(attempt) {
    const exp = Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** attempt);
    const jitter = Math.floor(this.randomFn() * Math.max(1, Math.floor(exp * 0.25)));
    return Math.min(this.maxDelayMs, exp + jitter);
  }

  _scheduleReconnect() {
    if (this.reconnectAttempts >= this.maxRetries) {
      this.emit('reconnect_failed');
      return;
    }
    const delayMs = this._computeBackoffMs(this.reconnectAttempts);
    this.reconnectAttempts += 1;
    this.stats.reconnects += 1;
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (!this.intentionalClose) {
        this.connect().catch(() => {
          // Next close/error will schedule the following retry
        });
      }
    }, delayMs);
    this._reconnectTimer.unref?.();
  }
}
