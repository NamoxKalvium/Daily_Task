import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { signToken } from '../src/auth.js';
import { createReservationApp } from '../src/app.js';
import { ReservationRealtimeClient } from '../src/wsClient.js';

const SECRET = 'day13-test-secret-key-at-least-32-chars';

function waitForEvent(emitter, eventName, predicate = () => true, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      emitter.off(eventName, handler);
      reject(new Error(`Timed out waiting for event: ${eventName}`));
    }, timeoutMs);

    function handler(data) {
      if (predicate(data)) {
        clearTimeout(timer);
        emitter.off(eventName, handler);
        resolve(data);
      }
    }

    emitter.on(eventName, handler);
  });
}

describe('Day 13 – Restaurant Reservation Realtime WebSockets', () => {
  let app;
  let baseUrl;
  let wsBaseUrl;
  let fixedNowMs;

  beforeEach(async () => {
    fixedNowMs = Date.parse('2026-12-08T12:00:00.000Z');
    app = createReservationApp({
      authSecret: SECRET,
      nowProvider: () => fixedNowMs,
      heartbeatIntervalMs: 0,
      replayBufferSize: 3
    });

    await new Promise((resolve) => {
      app.server.listen(0, '127.0.0.1', () => resolve());
    });
    const { port } = app.server.address();
    baseUrl = `http://127.0.0.1:${port}`;
    wsBaseUrl = `ws://127.0.0.1:${port}/ws`;
  });

  afterEach(async () => {
    await app.close();
  });

  it('rejects WebSocket connections with missing or expired tokens', async () => {
    await assert.rejects(
      () =>
        new Promise((resolve, reject) => {
          const ws = new WebSocket(wsBaseUrl);
          ws.addEventListener('open', () => resolve());
          ws.addEventListener('error', (err) => reject(err));
        })
    );

    const expiredToken = signToken(
      { sub: 'diner_1', role: 'diner', exp: Math.floor(fixedNowMs / 1000) - 10 },
      SECRET,
      { nowSeconds: Math.floor(fixedNowMs / 1000) - 100 }
    );

    await assert.rejects(
      () =>
        new Promise((resolve, reject) => {
          const ws = new WebSocket(`${wsBaseUrl}?token=${encodeURIComponent(expiredToken)}`);
          ws.addEventListener('open', () => resolve());
          ws.addEventListener('error', (err) => reject(err));
        })
    );
  });

  it('enforces channel authorization (diner cannot subscribe to host:floor or another diner)', async () => {
    const dinerToken = signToken({ sub: 'diner_alice', role: 'diner' }, SECRET, {
      nowSeconds: Math.floor(fixedNowMs / 1000)
    });
    const client = new ReservationRealtimeClient({
      url: `${wsBaseUrl}?token=${encodeURIComponent(dinerToken)}`
    });

    await client.connect();
    try {
      const err1Promise = waitForEvent(client, 'error', (e) => e.payload?.code === 'FORBIDDEN');
      client.subscribe('host:floor');
      const err1 = await err1Promise;
      assert.equal(err1.payload.code, 'FORBIDDEN');

      const err2Promise = waitForEvent(client, 'error', (e) => e.payload?.code === 'FORBIDDEN');
      client.subscribe('reservations:diner_bob');
      const err2 = await err2Promise;
      assert.equal(err2.payload.code, 'FORBIDDEN');
    } finally {
      client.close();
    }
  });

  it('broadcasts availability.updated & reservation.confirmed/cancelled with party size & 2h cancellation rules', async () => {
    const dinerToken = signToken({ sub: 'diner_alice', role: 'diner' }, SECRET, {
      nowSeconds: Math.floor(fixedNowMs / 1000)
    });
    const hostToken = signToken({ sub: 'host_maya', role: 'host' }, SECRET, {
      nowSeconds: Math.floor(fixedNowMs / 1000)
    });

    const dinerClient = new ReservationRealtimeClient({
      url: `${wsBaseUrl}?token=${encodeURIComponent(dinerToken)}`
    });
    const hostClient = new ReservationRealtimeClient({
      url: `${wsBaseUrl}?token=${encodeURIComponent(hostToken)}`
    });

    await Promise.all([dinerClient.connect(), hostClient.connect()]);

    try {
      const snapPromise = waitForEvent(dinerClient, 'availability.snapshot');
      dinerClient.subscribe('availability:2026-12-10');
      dinerClient.subscribe('reservations:me');
      hostClient.subscribe('host:floor');

      const snapshot = await snapPromise;
      assert.equal(snapshot.payload.slots['19:30'].remainingSeats, 12);
      assert.equal(snapshot.payload.slots['19:30'].status, 'OPEN');

      // 1. Party size > 8 rejected
      const badRes = await fetch(`${baseUrl}/api/v1/reservations`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${dinerToken}`
        },
        body: JSON.stringify({
          guestName: 'Alice',
          date: '2026-12-10',
          slot: '19:30',
          partySize: 9
        })
      });
      assert.equal(badRes.status, 400);

      // 2. Valid booking for 8 seats -> slot becomes LIMITED (4 left)
      const availUpdatedP = waitForEvent(dinerClient, 'availability.updated');
      const hostConfirmedP = waitForEvent(hostClient, 'reservation.confirmed');

      const createRes = await fetch(`${baseUrl}/api/v1/reservations`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${dinerToken}`,
          'Idempotency-Key': 'book-alice-1'
        },
        body: JSON.stringify({
          guestName: 'Alice',
          date: '2026-12-10',
          slot: '19:30',
          partySize: 8
        })
      });
      assert.equal(createRes.status, 201);
      const { reservation } = await createRes.json();

      const availEvt = await availUpdatedP;
      assert.equal(availEvt.payload.remainingSeats, 4);
      assert.equal(availEvt.payload.maxPartySizeAvailable, 4);
      assert.equal(availEvt.payload.status, 'LIMITED');
      assert.equal(availEvt.payload.reason, 'RESERVATION_CONFIRMED');

      const hostEvt = await hostConfirmedP;
      assert.equal(hostEvt.payload.reservationId, reservation.id);
      assert.equal(hostEvt.payload.partySize, 8);

      // 3. Late cancellation (< 2h before 19:30Z) rejected with 409
      const lateCancelRes = await fetch(`${baseUrl}/api/v1/reservations/${reservation.id}`, {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${dinerToken}`,
          'X-Simulated-Now': '2026-12-10T18:00:00.000Z'
        }
      });
      assert.equal(lateCancelRes.status, 409);

      // 4. On-time cancellation (>= 2h before 19:30Z) succeeds and broadcasts freed seats
      const cancelAvailP = waitForEvent(dinerClient, 'availability.updated');
      const cancelHostP = waitForEvent(hostClient, 'reservation.cancelled');

      const okCancelRes = await fetch(`${baseUrl}/api/v1/reservations/${reservation.id}`, {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${dinerToken}`,
          'X-Simulated-Now': '2026-12-10T16:30:00.000Z'
        }
      });
      assert.equal(okCancelRes.status, 200);

      const cancelAvailEvt = await cancelAvailP;
      assert.equal(cancelAvailEvt.payload.remainingSeats, 12);
      assert.equal(cancelAvailEvt.payload.status, 'OPEN');
      assert.equal(cancelAvailEvt.payload.reason, 'RESERVATION_CANCELLED');

      const cancelHostEvt = await cancelHostP;
      assert.equal(cancelHostEvt.payload.reservationId, reservation.id);
      assert.equal(cancelHostEvt.payload.status, 'CANCELLED');
    } finally {
      dinerClient.close();
      hostClient.close();
    }
  });

  it('replays missed events on reconnect (and falls back to snapshot when buffer overflows)', async () => {
    const dinerToken = signToken({ sub: 'diner_bob', role: 'diner' }, SECRET, {
      nowSeconds: Math.floor(fixedNowMs / 1000)
    });

    const client = new ReservationRealtimeClient({
      url: `${wsBaseUrl}?token=${encodeURIComponent(dinerToken)}`,
      baseDelayMs: 20,
      maxDelayMs: 100
    });

    await client.connect();
    try {
      const snapP = waitForEvent(client, 'availability.snapshot');
      client.subscribe('availability:2026-12-10');
      await snapP;

      // Simulate abrupt server-side socket drop while client is subscribed
      for (const conn of app.wss.connections) {
        conn.socket.destroy();
      }

      // While disconnected, 2 bookings happen (seq 1 and seq 2 — within replayBufferSize=3)
      const r1 = await fetch(`${baseUrl}/api/v1/reservations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${dinerToken}` },
        body: JSON.stringify({ guestName: 'Bob1', date: '2026-12-10', slot: '18:00', partySize: 4 })
      });
      assert.equal(r1.status, 201);

      const r2 = await fetch(`${baseUrl}/api/v1/reservations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${dinerToken}` },
        body: JSON.stringify({ guestName: 'Bob2', date: '2026-12-10', slot: '18:00', partySize: 4 })
      });
      assert.equal(r2.status, 201);

      const replayDone = waitForEvent(client, 'replay.complete');
      const replayResult = await replayDone;
      assert.equal(replayResult.payload.replayedCount, 2);
      assert.equal(replayResult.payload.currentSeq, 2);
      assert.equal(client.availabilityByDate.get('2026-12-10')['18:00'].remainingSeats, 4);

      // Now test snapshot fallback when gap > replayBufferSize (3)
      const client2 = new ReservationRealtimeClient({
        url: `${wsBaseUrl}?token=${encodeURIComponent(dinerToken)}`
      });
      await client2.connect();
      client2.lastSeqByChannel.set('availability:2026-12-10', 0);

      // Push 2 more events -> total 4 events, buffer only holds [2, 3, 4], so lastSeq=0 cannot replay
      await fetch(`${baseUrl}/api/v1/reservations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${dinerToken}` },
        body: JSON.stringify({ guestName: 'Bob3', date: '2026-12-10', slot: '21:00', partySize: 2 })
      });
      await fetch(`${baseUrl}/api/v1/reservations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${dinerToken}` },
        body: JSON.stringify({ guestName: 'Bob4', date: '2026-12-10', slot: '21:00', partySize: 2 })
      });

      const fallbackSnapP = waitForEvent(client2, 'availability.snapshot');
      client2.subscribe('availability:2026-12-10');
      const fallbackSnap = await fallbackSnapP;
      assert.equal(fallbackSnap.seq, 4);
      assert.equal(fallbackSnap.payload.slots['18:00'].remainingSeats, 4);
      assert.equal(fallbackSnap.payload.slots['21:00'].remainingSeats, 8);
      client2.close();
    } finally {
      client.close();
    }
  });

  it('drops duplicate eventIds and stale out-of-order sequences', () => {
    const client = new ReservationRealtimeClient({ url: wsBaseUrl });

    const evt3 = {
      eventId: 'evt_000003',
      event: 'availability.updated',
      version: 1,
      channel: 'availability:2026-12-10',
      seq: 3,
      occurredAt: '2026-12-08T12:00:03.000Z',
      payload: {
        date: '2026-12-10',
        slot: '19:30',
        capacity: 12,
        bookedSeats: 10,
        remainingSeats: 2,
        maxPartySizeAvailable: 2,
        status: 'LIMITED'
      }
    };

    // Accepted first time
    assert.equal(client.ingestEnvelope(evt3), true);
    assert.equal(client.availabilityByDate.get('2026-12-10')['19:30'].remainingSeats, 2);

    // Duplicate eventId dropped
    assert.equal(client.ingestEnvelope(evt3), false);
    assert.equal(client.stats.duplicatesDropped, 1);

    // Stale seq=2 with a new eventId dropped without overwriting remainingSeats=2
    const staleEvt2 = {
      ...evt3,
      eventId: 'evt_000002',
      seq: 2,
      payload: { ...evt3.payload, bookedSeats: 12, remainingSeats: 0, status: 'FULL' }
    };
    assert.equal(client.ingestEnvelope(staleEvt2), false);
    assert.equal(client.stats.staleDropped, 1);
    assert.equal(client.availabilityByDate.get('2026-12-10')['19:30'].remainingSeats, 2);
  });
});
