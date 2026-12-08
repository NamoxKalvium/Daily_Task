import { createReservationApp } from './app.js';

const port = Number(process.env.PORT ?? 3013);
const authSecret = process.env.RESERVATION_AUTH_SECRET;
const heartbeatIntervalMs = Number(process.env.HEARTBEAT_INTERVAL_MS ?? 15000);
const replayBufferSize = Number(process.env.REPLAY_BUFFER_SIZE ?? 100);

const app = createReservationApp({
  authSecret,
  heartbeatIntervalMs,
  replayBufferSize
});

app.server.listen(port, () => {
  console.log(`Day 13 Restaurant Reservation Realtime Server listening on http://127.0.0.1:${port}`);
});
