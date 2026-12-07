import crypto from 'node:crypto';

/**
 * Simulated primary database repository for saved trips, day-by-day activities,
 * and collaborator permissions. Tracks `queryCount` and optional `simulatedLatencyMs`
 * to measure before/after cache impact.
 */
export class TripRepository {
  constructor({ simulatedLatencyMs = 0 } = {}) {
    this.simulatedLatencyMs = simulatedLatencyMs;
    this.trips = new Map();
    this.activities = new Map();
    this.collaborators = new Map();
    this.queryCount = 0;
  }

  async _simulateDbWork() {
    this.queryCount += 1;
    if (this.simulatedLatencyMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.simulatedLatencyMs));
    }
  }

  resetQueryCount() {
    this.queryCount = 0;
  }

  seedTrip(trip, activities = [], collaborators = []) {
    const now = new Date().toISOString();
    this.trips.set(trip.id, {
      id: trip.id,
      title: trip.title,
      destination: trip.destination,
      startDate: trip.startDate,
      endDate: trip.endDate,
      notes: trip.notes ?? '',
      updatedAt: now,
    });
    this.activities.set(
      trip.id,
      activities.map((a) => ({
        id: a.id || `act_${crypto.randomUUID().slice(0, 8)}`,
        day: a.day,
        time: a.time,
        title: a.title,
        location: a.location ?? '',
        estimatedCostUsd: a.estimatedCostUsd ?? 0,
      }))
    );
    this.collaborators.set(
      trip.id,
      collaborators.map((c) => ({
        userId: c.userId,
        name: c.name,
        role: c.role ?? 'editor',
      }))
    );
  }

  async getFullItinerary(tripId) {
    // Represents an expensive multi-collection aggregation (trip + activities + collaborators)
    await this._simulateDbWork();

    const trip = this.trips.get(tripId);
    if (!trip) return null;

    const rawActivities = this.activities.get(tripId) ?? [];
    const collaborators = this.collaborators.get(tripId) ?? [];

    const sortedActivities = [...rawActivities].sort((a, b) => {
      if (a.day !== b.day) return a.day - b.day;
      return a.time.localeCompare(b.time);
    });

    const daysMap = new Map();
    let totalEstimatedCostUsd = 0;
    for (const act of sortedActivities) {
      totalEstimatedCostUsd += act.estimatedCostUsd;
      if (!daysMap.has(act.day)) daysMap.set(act.day, []);
      daysMap.get(act.day).push(act);
    }

    const days = Array.from(daysMap.entries()).map(([day, items]) => ({
      day,
      activities: items,
    }));

    return {
      trip: { ...trip },
      collaborators: collaborators.map((c) => ({ ...c })),
      days,
      summary: {
        totalDays: days.length,
        totalActivities: sortedActivities.length,
        totalEstimatedCostUsd,
        collaboratorCount: collaborators.length,
      },
    };
  }

  async updateTrip(tripId, patch) {
    await this._simulateDbWork();
    const trip = this.trips.get(tripId);
    if (!trip) return null;

    const updated = {
      ...trip,
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.destination !== undefined ? { destination: patch.destination } : {}),
      ...(patch.startDate !== undefined ? { startDate: patch.startDate } : {}),
      ...(patch.endDate !== undefined ? { endDate: patch.endDate } : {}),
      ...(patch.notes !== undefined ? { notes: patch.notes } : {}),
      updatedAt: new Date().toISOString(),
    };
    this.trips.set(tripId, updated);
    return updated;
  }

  async addActivity(tripId, activity) {
    await this._simulateDbWork();
    if (!this.trips.has(tripId)) return null;

    const created = {
      id: activity.id || `act_${crypto.randomUUID().slice(0, 8)}`,
      day: activity.day,
      time: activity.time,
      title: activity.title,
      location: activity.location ?? '',
      estimatedCostUsd: activity.estimatedCostUsd ?? 0,
    };
    const list = this.activities.get(tripId) ?? [];
    list.push(created);
    this.activities.set(tripId, list);
    return created;
  }

  async updateActivity(tripId, activityId, patch) {
    await this._simulateDbWork();
    const list = this.activities.get(tripId);
    if (!list) return null;

    const idx = list.findIndex((a) => a.id === activityId);
    if (idx === -1) return null;

    list[idx] = {
      ...list[idx],
      ...(patch.day !== undefined ? { day: patch.day } : {}),
      ...(patch.time !== undefined ? { time: patch.time } : {}),
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.location !== undefined ? { location: patch.location } : {}),
      ...(patch.estimatedCostUsd !== undefined ? { estimatedCostUsd: patch.estimatedCostUsd } : {}),
    };
    return list[idx];
  }

  async deleteActivity(tripId, activityId) {
    await this._simulateDbWork();
    const list = this.activities.get(tripId);
    if (!list) return false;

    const next = list.filter((a) => a.id !== activityId);
    if (next.length === list.length) return false;
    this.activities.set(tripId, next);
    return true;
  }

  async upsertCollaborator(tripId, collaborator) {
    await this._simulateDbWork();
    if (!this.trips.has(tripId)) return null;

    const list = this.collaborators.get(tripId) ?? [];
    const idx = list.findIndex((c) => c.userId === collaborator.userId);
    const record = {
      userId: collaborator.userId,
      name: collaborator.name,
      role: collaborator.role ?? 'editor',
    };
    if (idx === -1) list.push(record);
    else list[idx] = record;

    this.collaborators.set(tripId, list);
    return record;
  }

  async removeCollaborator(tripId, userId) {
    await this._simulateDbWork();
    const list = this.collaborators.get(tripId);
    if (!list) return false;

    const next = list.filter((c) => c.userId !== userId);
    if (next.length === list.length) return false;
    this.collaborators.set(tripId, next);
    return true;
  }
}
