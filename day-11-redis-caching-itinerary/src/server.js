import { createRedisClient } from './cache/redisClient.js';
import { ItineraryCache } from './cache/itineraryCache.js';
import { TripRepository } from './db/tripRepository.js';
import { createApp } from './app.js';

const PORT = Number(process.env.PORT || 3011);

const redis = createRedisClient();
const cache = new ItineraryCache(redis);
const repository = new TripRepository({ simulatedLatencyMs: 25 });

repository.seedTrip(
  {
    id: 'trip_kyoto_2026',
    title: 'Autumn in Kyoto',
    destination: 'Kyoto, Japan',
    startDate: '2026-11-10',
    endDate: '2026-11-14',
    notes: 'Shared family & friends itinerary',
  },
  [
    { id: 'act_1', day: 1, time: '09:00', title: 'Fushimi Inari Taisha', location: 'Fushimi', estimatedCostUsd: 0 },
    { id: 'act_2', day: 1, time: '13:00', title: 'Nishiki Market Lunch', location: 'Nakagyo', estimatedCostUsd: 35 },
    { id: 'act_3', day: 2, time: '08:30', title: 'Arashiyama Bamboo Grove', location: 'Ukyo', estimatedCostUsd: 15 },
  ],
  [
    { userId: 'usr_namo', name: 'Namo', role: 'owner' },
    { userId: 'usr_aisha', name: 'Aisha', role: 'editor' },
  ]
);

const server = createApp({ repository, cache });

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Travel Itinerary API listening on http://127.0.0.1:${PORT}`);
});
