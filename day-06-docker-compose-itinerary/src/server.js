import express from 'express';
import mongoose from 'mongoose';
import { z } from 'zod';
import { ItineraryItem, Trip } from './models.js';

const PORT = Number(process.env.PORT || 3006);
const MONGODB_URI = process.env.MONGODB_URI;

if (!MONGODB_URI) {
  throw new Error('MONGODB_URI environment variable is required.');
}

const createTripSchema = z.object({
  title: z.string().trim().min(3).max(100),
  city: z.string().trim().min(2).max(80),
  countryCode: z.string().regex(/^[A-Za-z]{2}$/),
  startDate: z.string().datetime(),
  endDate: z.string().datetime(),
  collaborators: z
    .array(
      z.object({
        email: z.string().email(),
        role: z.enum(['owner', 'editor', 'viewer']),
      })
    )
    .default([]),
});

const createItemSchema = z.object({
  dayNumber: z.number().int().min(1).max(90),
  category: z.enum(['flight', 'lodging', 'activity', 'dining', 'transit']),
  title: z.string().trim().min(2).max(120),
  addedBy: z.string().email(),
});

const app = express();
app.use(express.json({ limit: '16kb' }));

app.get('/api/v1/health', async (_req, res) => {
  const ready = mongoose.connection.readyState === 1;
  if (!ready) {
    return res.status(503).json({ status: 'degraded', mongodb: 'disconnected' });
  }
  await mongoose.connection.db.admin().ping();
  return res.json({ status: 'ok', mongodb: 'connected', service: 'travel-itinerary-api' });
});

app.post('/api/v1/trips', async (req, res, next) => {
  try {
    const parsed = createTripSchema.parse(req.body);
    const trip = await Trip.create(parsed);
    res.status(201).json({ trip });
  } catch (err) {
    next(err);
  }
});

app.get('/api/v1/trips', async (_req, res, next) => {
  try {
    const trips = await Trip.find().sort({ createdAt: -1 }).lean();
    res.json({ count: trips.length, trips });
  } catch (err) {
    next(err);
  }
});

app.post('/api/v1/trips/:tripId/items', async (req, res, next) => {
  try {
    const trip = await Trip.findById(req.params.tripId);
    if (!trip) {
      return res.status(404).json({ error: { code: 'TRIP_NOT_FOUND', message: 'Trip not found.' } });
    }
    const parsed = createItemSchema.parse(req.body);
    const item = await ItineraryItem.create({
      tripId: trip._id,
      ...parsed,
    });
    res.status(201).json({ item });
  } catch (err) {
    next(err);
  }
});

app.get('/api/v1/trips/:tripId', async (req, res, next) => {
  try {
    const trip = await Trip.findById(req.params.tripId).lean();
    if (!trip) {
      return res.status(404).json({ error: { code: 'TRIP_NOT_FOUND', message: 'Trip not found.' } });
    }
    const items = await ItineraryItem.find({ tripId: trip._id }).sort({ dayNumber: 1 }).lean();
    res.json({ trip, items });
  } catch (err) {
    next(err);
  }
});

app.use((err, _req, res, _next) => {
  if (err instanceof z.ZodError) {
    return res.status(400).json({
      error: { code: 'VALIDATION_ERROR', details: err.issues },
    });
  }
  return res.status(500).json({
    error: { code: 'INTERNAL_ERROR', message: err?.message ?? 'Unexpected error' },
  });
});

await mongoose.connect(MONGODB_URI);
app.listen(PORT, '0.0.0.0', () => {
  console.log(`Travel Itinerary API listening on port ${PORT}`);
});
