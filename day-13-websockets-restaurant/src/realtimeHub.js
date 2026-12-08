const AVAILABILITY_CHANNEL_RE = /^availability:(\d{4}-\d{2}-\d{2})$/;
const RESERVATIONS_CHANNEL_RE = /^reservations:([a-zA-Z0-9_-]+)$/;

export class RealtimeHub {
  constructor({ store, replayBufferSize = 100, nowProvider = () => Date.now() }) {
    this.store = store;
    this.replayBufferSize = replayBufferSize;
    this.nowProvider = nowProvider;
    this._nextEventNum = 1;
    this._seqByChannel = new Map();
    this._bufferByChannel = new Map();
    this._subscribers = new Map(); // channel -> Set<WebSocketConnection>
    this._channelsByConn = new Map(); // WebSocketConnection -> Set<string>

    this.store.on('reservation.confirmed', ({ reservation, slotState }) => {
      this._onReservationConfirmed(reservation, slotState);
    });
    this.store.on('reservation.cancelled', ({ reservation, slotState }) => {
      this._onReservationCancelled(reservation, slotState);
    });
  }

  attachConnection(conn) {
    this._channelsByConn.set(conn, new Set());

    conn.sendJson(
      this._buildEnvelope({
        event: 'connection.ack',
        channel: 'system',
        seq: 0,
        payload: {
          userId: conn.context.userId,
          role: conn.context.role,
          serverTime: new Date(this.nowProvider()).toISOString()
        }
      })
    );

    conn.on('message', (raw) => this._handleClientMessage(conn, raw));
    conn.on('close', () => this._cleanupConnection(conn));
  }

  _buildEnvelope({ event, channel, seq, payload }) {
    return {
      eventId: `evt_${String(this._nextEventNum++).padStart(6, '0')}`,
      event,
      version: 1,
      channel,
      seq,
      occurredAt: new Date(this.nowProvider()).toISOString(),
      payload
    };
  }

  _nextSeq(channel) {
    const next = (this._seqByChannel.get(channel) ?? 0) + 1;
    this._seqByChannel.set(channel, next);
    return next;
  }

  _currentSeq(channel) {
    return this._seqByChannel.get(channel) ?? 0;
  }

  _appendAndBroadcast(channel, event, payload) {
    const seq = this._nextSeq(channel);
    const envelope = this._buildEnvelope({ event, channel, seq, payload });

    const buf = this._bufferByChannel.get(channel) ?? [];
    buf.push(envelope);
    if (buf.length > this.replayBufferSize) {
      buf.shift();
    }
    this._bufferByChannel.set(channel, buf);

    const subs = this._subscribers.get(channel);
    if (subs) {
      for (const conn of subs) {
        conn.sendJson(envelope);
      }
    }
    return envelope;
  }

  _onReservationConfirmed(reservation, slotState) {
    this._appendAndBroadcast(`availability:${reservation.date}`, 'availability.updated', {
      date: reservation.date,
      slot: reservation.slot,
      reason: 'RESERVATION_CONFIRMED',
      deltaSeats: -reservation.partySize,
      partySize: reservation.partySize,
      ...slotState
    });

    const resPayload = {
      reservationId: reservation.id,
      userId: reservation.userId,
      guestName: reservation.guestName,
      date: reservation.date,
      slot: reservation.slot,
      partySize: reservation.partySize,
      status: reservation.status,
      cancellationDeadline: reservation.cancellationDeadline
    };
    this._appendAndBroadcast(`reservations:${reservation.userId}`, 'reservation.confirmed', resPayload);
    this._appendAndBroadcast('host:floor', 'reservation.confirmed', resPayload);
  }

  _onReservationCancelled(reservation, slotState) {
    this._appendAndBroadcast(`availability:${reservation.date}`, 'availability.updated', {
      date: reservation.date,
      slot: reservation.slot,
      reason: 'RESERVATION_CANCELLED',
      deltaSeats: reservation.partySize,
      partySize: reservation.partySize,
      ...slotState
    });

    const cancelPayload = {
      reservationId: reservation.id,
      userId: reservation.userId,
      date: reservation.date,
      slot: reservation.slot,
      partySize: reservation.partySize,
      status: reservation.status,
      cancelledAt: reservation.cancelledAt
    };
    this._appendAndBroadcast(`reservations:${reservation.userId}`, 'reservation.cancelled', cancelPayload);
    this._appendAndBroadcast('host:floor', 'reservation.cancelled', cancelPayload);
  }

  _authorizeChannel(conn, rawChannel) {
    if (typeof rawChannel !== 'string') {
      return { ok: false, code: 'INVALID_CHANNEL', message: 'Channel must be a string' };
    }

    if (rawChannel === 'host:floor') {
      if (conn.context.role !== 'host') {
        return { ok: false, code: 'FORBIDDEN', message: 'host role required for host:floor' };
      }
      return { ok: true, resolvedChannel: 'host:floor', kind: 'host' };
    }

    const availMatch = rawChannel.match(AVAILABILITY_CHANNEL_RE);
    if (availMatch) {
      return { ok: true, resolvedChannel: rawChannel, kind: 'availability', date: availMatch[1] };
    }

    if (rawChannel === 'reservations:me') {
      return { ok: true, resolvedChannel: `reservations:${conn.context.userId}`, kind: 'reservations' };
    }

    const resMatch = rawChannel.match(RESERVATIONS_CHANNEL_RE);
    if (resMatch) {
      const targetUser = resMatch[1];
      if (conn.context.role !== 'host' && targetUser !== conn.context.userId) {
        return { ok: false, code: 'FORBIDDEN', message: 'Cannot subscribe to another user reservations' };
      }
      return { ok: true, resolvedChannel: rawChannel, kind: 'reservations' };
    }

    return { ok: false, code: 'INVALID_CHANNEL', message: `Unknown channel format: ${rawChannel}` };
  }

  _handleClientMessage(conn, raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      this._sendError(conn, 'BAD_MESSAGE', 'Message must be valid JSON');
      return;
    }

    if (!msg || typeof msg !== 'object') {
      this._sendError(conn, 'BAD_MESSAGE', 'Message must be a JSON object');
      return;
    }

    if (msg.action === 'ping') {
      conn.sendJson(
        this._buildEnvelope({
          event: 'pong',
          channel: 'system',
          seq: 0,
          payload: { clientTime: msg.clientTime ?? null, serverTime: this.nowProvider() }
        })
      );
      return;
    }

    if (msg.action === 'subscribe') {
      const authz = this._authorizeChannel(conn, msg.channel);
      if (!authz.ok) {
        this._sendError(conn, authz.code, authz.message);
        return;
      }

      const channel = authz.resolvedChannel;
      let subs = this._subscribers.get(channel);
      if (!subs) {
        subs = new Set();
        this._subscribers.set(channel, subs);
      }
      subs.add(conn);
      this._channelsByConn.get(conn)?.add(channel);

      this._syncChannelOnSubscribe(conn, channel, authz, msg.lastSeq);
      return;
    }

    if (msg.action === 'unsubscribe') {
      const authz = this._authorizeChannel(conn, msg.channel);
      const channel = authz.ok ? authz.resolvedChannel : msg.channel;
      this._subscribers.get(channel)?.delete(conn);
      this._channelsByConn.get(conn)?.delete(channel);
      return;
    }

    this._sendError(conn, 'BAD_MESSAGE', `Unsupported action: ${msg.action}`);
  }

  _syncChannelOnSubscribe(conn, channel, authz, lastSeq) {
    const currentSeq = this._currentSeq(channel);
    const buf = this._bufferByChannel.get(channel) ?? [];
    const oldestBufferedSeq = buf.length > 0 ? buf[0].seq : currentSeq + 1;

    const canReplay =
      Number.isInteger(lastSeq) &&
      lastSeq >= 0 &&
      lastSeq <= currentSeq &&
      (lastSeq === currentSeq || lastSeq + 1 >= oldestBufferedSeq);

    if (canReplay) {
      const missed = buf.filter((evt) => evt.seq > lastSeq);
      for (const evt of missed) {
        conn.sendJson(evt);
      }
      conn.sendJson(
        this._buildEnvelope({
          event: 'replay.complete',
          channel,
          seq: currentSeq,
          payload: { channel, replayedCount: missed.length, currentSeq }
        })
      );
      return;
    }

    if (authz.kind === 'availability') {
      const snapshot = this.store.getAvailability({ date: authz.date });
      conn.sendJson(
        this._buildEnvelope({
          event: 'availability.snapshot',
          channel,
          seq: currentSeq,
          payload: { ...snapshot, seq: currentSeq }
        })
      );
      return;
    }

    conn.sendJson(
      this._buildEnvelope({
        event: 'replay.complete',
        channel,
        seq: currentSeq,
        payload: { channel, replayedCount: 0, currentSeq, snapshotReset: true }
      })
    );
  }

  _sendError(conn, code, message) {
    conn.sendJson(
      this._buildEnvelope({
        event: 'error',
        channel: 'system',
        seq: 0,
        payload: { code, message }
      })
    );
  }

  _cleanupConnection(conn) {
    const channels = this._channelsByConn.get(conn);
    if (channels) {
      for (const ch of channels) {
        this._subscribers.get(ch)?.delete(conn);
      }
      this._channelsByConn.delete(conn);
    }
  }
}
