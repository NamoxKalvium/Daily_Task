import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "../src/reservationServer.js";

async function withServer(options, fn) {
  const server = createServer(options);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("CORS preflight rejects disallowed origin with 403 and no Access-Control-Allow-Origin", async () => {
  await withServer({ allowedOrigins: ["https://reserve.bistro.local"] }, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/v1/reservations`, {
      method: "OPTIONS",
      headers: {
        Origin: "http://localhost:5173",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type",
      },
    });
    assert.equal(res.status, 403);
    assert.equal(res.headers.get("access-control-allow-origin"), null);
    const body = await res.json();
    assert.equal(body.error, "CORS_ORIGIN_DENIED");
  });
});

test("CORS preflight succeeds with 204 for allowed origin and headers", async () => {
  await withServer(
    { allowedOrigins: ["https://reserve.bistro.local", "http://localhost:5173"] },
    async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/v1/reservations`, {
        method: "OPTIONS",
        headers: {
          Origin: "http://localhost:5173",
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "content-type,x-idempotency-key",
        },
      });
      assert.equal(res.status, 204);
      assert.equal(res.headers.get("access-control-allow-origin"), "http://localhost:5173");
      assert.match(res.headers.get("access-control-allow-methods"), /POST/);
      assert.match(res.headers.get("access-control-allow-headers"), /X-Idempotency-Key/);
    }
  );
});

test("Party size validation enforces 1..8 range with 400 Bad Request", async () => {
  await withServer({}, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/v1/reservations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        guestName: "Liam",
        date: "2026-12-03",
        slot: "19:30",
        partySize: 9,
      }),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error, "INVALID_PARTY_SIZE");
  });
});

test("Availability, 409 slot capacity conflict, idempotency replay, and 2h cancellation rule", async () => {
  const fixedNow = new Date("2026-12-03T16:00:00Z");
  await withServer({ nowProvider: () => fixedNow }, async (baseUrl) => {
    // 1. Book 8 seats for 19:30
    const res1 = await fetch(`${baseUrl}/api/v1/reservations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Idempotency-Key": "idem-1",
      },
      body: JSON.stringify({
        guestName: "Amina",
        date: "2026-12-03",
        slot: "19:30",
        partySize: 8,
      }),
    });
    assert.equal(res1.status, 201);
    const body1 = await res1.json();
    assert.equal(body1.outcome, "created");
    const resId = body1.reservation.id;

    // 2. Idempotent retry returns 200 OK without double-booking
    const replay = await fetch(`${baseUrl}/api/v1/reservations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Idempotency-Key": "idem-1",
      },
      body: JSON.stringify({
        guestName: "Amina",
        date: "2026-12-03",
        slot: "19:30",
        partySize: 8,
      }),
    });
    assert.equal(replay.status, 200);
    const replayBody = await replay.json();
    assert.equal(replayBody.outcome, "idempotent_replay");
    assert.equal(replayBody.reservation.id, resId);

    // 3. Requesting 5 more seats exceeds capacity (12 - 8 = 4 remaining) -> 409 Conflict
    const resConflict = await fetch(`${baseUrl}/api/v1/reservations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        guestName: "Noah",
        date: "2026-12-03",
        slot: "19:30",
        partySize: 5,
      }),
    });
    assert.equal(resConflict.status, 409);
    const conflictBody = await resConflict.json();
    assert.equal(conflictBody.error, "SLOT_CAPACITY_EXCEEDED");
    assert.equal(conflictBody.remainingSeats, 4);

    // 4. Attempt cancel inside 2-hour cutoff (18:15Z for 19:30Z) -> 409 Conflict
    const lateCancel = await fetch(`${baseUrl}/api/v1/reservations/${resId}`, {
      method: "DELETE",
      headers: { "X-Simulated-Now": "2026-12-03T18:15:00Z" },
    });
    assert.equal(lateCancel.status, 409);
    const lateBody = await lateCancel.json();
    assert.equal(lateBody.error, "CANCELLATION_WINDOW_CLOSED");

    // 5. Cancel outside 2-hour cutoff (16:00Z for 19:30Z) -> 200 OK & seats released
    const validCancel = await fetch(`${baseUrl}/api/v1/reservations/${resId}`, {
      method: "DELETE",
      headers: { "X-Simulated-Now": "2026-12-03T16:00:00Z" },
    });
    assert.equal(validCancel.status, 200);
    const cancelBody = await validCancel.json();
    assert.equal(cancelBody.outcome, "cancelled");

    // 6. Availability for 5 seats is now true again
    const availRes = await fetch(
      `${baseUrl}/api/v1/availability?date=2026-12-03&partySize=5`
    );
    assert.equal(availRes.status, 200);
    const availBody = await availRes.json();
    const slot1930 = availBody.slots.find((s) => s.slot === "19:30");
    assert.equal(slot1930.remainingSeats, 12);
    assert.equal(slot1930.available, true);
  });
});
