/**
 * Redis-style Cache-Aside layer for GET /api/trips/:tripId/itinerary.
 * Features:
 * - Versioned key: itinerary:v1:trip:{tripId}
 * - TTL + jitter to prevent synchronized expiration stampedes
 * - Single-flight request coalescing for concurrent cache misses
 * - Active DEL invalidation on mutations
 * - Fail-open boundary (X-Cache: BYPASS) when cache is unavailable
 */
export class ItineraryCache {
  constructor({ baseTtlSeconds = 300, maxJitterSeconds = 30 } = {}) {
    this.baseTtlSeconds = baseTtlSeconds;
    this.maxJitterSeconds = maxJitterSeconds;
    this.store = new Map();
    this.inFlight = new Map();
    this.available = true;
    this.metrics = {
      hits: 0,
      misses: 0,
      bypasses: 0,
      invalidations: 0,
      coalesced: 0,
    };
  }

  static keyForTrip(tripId) {
    return `itinerary:v1:trip:${tripId}`;
  }

  setAvailable(isAvailable) {
    this.available = isAvailable;
  }

  async getOrLoad(tripId, loaderFn) {
    const key = ItineraryCache.keyForTrip(tripId);

    if (!this.available) {
      this.metrics.bypasses += 1;
      const value = await loaderFn();
      return { value, cacheStatus: 'BYPASS' };
    }

    const cached = this.store.get(key);
    if (cached && cached.expiresAt > Date.now()) {
      this.metrics.hits += 1;
      return { value: JSON.parse(cached.payload), cacheStatus: 'HIT' };
    }
    if (cached) {
      this.store.delete(key);
    }

    if (this.inFlight.has(key)) {
      this.metrics.coalesced += 1;
      const value = await this.inFlight.get(key);
      return { value, cacheStatus: 'HIT' };
    }

    this.metrics.misses += 1;
    const loadPromise = (async () => {
      try {
        const fresh = await loaderFn();
        if (fresh && this.available) {
          const jitter = Math.floor(Math.random() * (this.maxJitterSeconds + 1));
          const ttlMs = (this.baseTtlSeconds + jitter) * 1000;
          this.store.set(key, {
            payload: JSON.stringify(fresh),
            expiresAt: Date.now() + ttlMs,
          });
        }
        return fresh;
      } finally {
        this.inFlight.delete(key);
      }
    })();

    this.inFlight.set(key, loadPromise);
    const value = await loadPromise;
    return { value, cacheStatus: 'MISS' };
  }

  async invalidate(tripId) {
    if (!this.available) {
      return false;
    }
    this.metrics.invalidations += 1;
    return this.store.delete(ItineraryCache.keyForTrip(tripId));
  }
}
