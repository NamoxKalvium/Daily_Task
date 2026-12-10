import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

export class ConflictError extends Error {
  constructor(message, currentVersion) {
    super(message);
    this.name = 'ConflictError';
    this.statusCode = 409;
    this.currentVersion = currentVersion;
  }
}

export class NotFoundError extends Error {
  constructor(message) {
    super(message);
    this.name = 'NotFoundError';
    this.statusCode = 404;
  }
}

export class ForbiddenError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ForbiddenError';
    this.statusCode = 403;
  }
}

/**
 * Simulated Primary Database (PostgreSQL/Document Store abstraction)
 * for saved trips, day-ordered activities, collaborators, and transactional outbox.
 */
export class TripStore {
  constructor({ simulatedReadLatencyMs = 15, simulatedWriteLatencyMs = 20 } = {}) {
    this.simulatedReadLatencyMs = simulatedReadLatencyMs;
    this.simulatedWriteLatencyMs = simulatedWriteLatencyMs;
    this.trips = new Map();
    this.activities = new Map(); // tripId -> Array<Activity>
    this.collaborators = new Map(); // tripId -> Map<userId, role>
    this.outbox = [];
    this.metrics = {
      readQueries: 0,
      writeQueries: 0,
      conflicts: 0,
    };
  }

  seedTrip({
    tripId = 'trip_kyoto_2026',
    title = 'Kyoto Autumn Itinerary',
    ownerId = 'user_alice',
    startDate = '2026-11-10',
    endDate = '2026-11-14',
    activities = [],
    collaborators = {},
  } = {}) {
    this.trips.set(tripId, {
      id: tripId,
      title,
      ownerId,
      startDate,
      endDate,
      version: 1,
      updatedAt: new Date().toISOString(),
    });

    this.activities.set(
      tripId,
      activities.map((a, idx) => ({
        id: a.id ?? `act_${randomUUID().slice(0, 8)}`,
        dayIndex: a.dayIndex ?? 1,
        sortOrder: a.sortOrder ?? idx + 1,
        title: a.title,
        costUsd: a.costUsd ?? 0,
      }))
    );

    const collabMap = new Map([[ownerId, 'owner']]);
    for (const [uid, role] of Object.entries(collaborators)) {
      collabMap.set(uid, role);
    }
    this.collaborators.set(tripId, collabMap);
  }

  async getItinerary(tripId) {
    this.metrics.readQueries += 1;
    if (this.simulatedReadLatencyMs > 0) {
      await delay(this.simulatedReadLatencyMs);
    }

    const trip = this.trips.get(tripId);
    if (!trip) return null;

    const items = [...(this.activities.get(tripId) ?? [])].sort(
      (a, b) => a.dayIndex - b.dayIndex || a.sortOrder - b.sortOrder
    );
    const collabMap = this.collaborators.get(tripId) ?? new Map();
    const totalCostUsd = items.reduce((sum, item) => sum + item.costUsd, 0);

    return {
      ...trip,
      activities: items,
      collaborators: Array.from(collabMap.entries()).map(([userId, role]) => ({
        userId,
        role,
      })),
      totalCostUsd,
    };
  }

  _assertCanEdit(tripId, actorId) {
    const trip = this.trips.get(tripId);
    if (!trip) {
      throw new NotFoundError(`Trip ${tripId} not found`);
    }
    const role = this.collaborators.get(tripId)?.get(actorId);
    if (role !== 'owner' && role !== 'editor') {
      throw new ForbiddenError(`User ${actorId} does not have edit permission on ${tripId}`);
    }
    return trip;
  }

  _assertExpectedVersion(trip, expectedVersion) {
    if (expectedVersion !== undefined && expectedVersion !== null && Number(expectedVersion) !== trip.version) {
      this.metrics.conflicts += 1;
      throw new ConflictError(
        `Stale itinerary version: expected ${expectedVersion}, current is ${trip.version}`,
        trip.version
      );
    }
  }

  async addActivity(tripId, { actorId, expectedVersion, dayIndex = 1, title, costUsd = 0 }) {
    this.metrics.writeQueries += 1;
    if (this.simulatedWriteLatencyMs > 0) {
      await delay(this.simulatedWriteLatencyMs);
    }

    const trip = this._assertCanEdit(tripId, actorId);
    this._assertExpectedVersion(trip, expectedVersion);

    const list = this.activities.get(tripId) ?? [];
    const nextOrder = list.filter((a) => a.dayIndex === dayIndex).length + 1;
    const activity = {
      id: `act_${randomUUID().slice(0, 8)}`,
      dayIndex,
      sortOrder: nextOrder,
      title,
      costUsd,
    };
    list.push(activity);
    this.activities.set(tripId, list);

    trip.version += 1;
    trip.updatedAt = new Date().toISOString();

    const event = {
      eventId: `evt_${randomUUID().slice(0, 8)}`,
      type: 'ACTIVITY_ADDED',
      tripId,
      actorId,
      version: trip.version,
      payload: { activityId: activity.id, title: activity.title, dayIndex },
      createdAt: trip.updatedAt,
    };
    this.outbox.push(event);

    return { activity, version: trip.version, event };
  }

  async addCollaborator(tripId, { actorId, expectedVersion, targetUserId, role = 'editor' }) {
    this.metrics.writeQueries += 1;
    if (this.simulatedWriteLatencyMs > 0) {
      await delay(this.simulatedWriteLatencyMs);
    }

    const trip = this._assertCanEdit(tripId, actorId);
    this._assertExpectedVersion(trip, expectedVersion);

    const collabMap = this.collaborators.get(tripId);
    collabMap.set(targetUserId, role);

    trip.version += 1;
    trip.updatedAt = new Date().toISOString();

    const event = {
      eventId: `evt_${randomUUID().slice(0, 8)}`,
      type: 'COLLABORATOR_ADDED',
      tripId,
      actorId,
      version: trip.version,
      payload: { targetUserId, role },
      createdAt: trip.updatedAt,
    };
    this.outbox.push(event);

    return { targetUserId, role, version: trip.version, event };
  }
}
