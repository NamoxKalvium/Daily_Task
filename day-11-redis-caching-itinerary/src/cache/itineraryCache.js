const DEFAULT_BASE_TTL_SECONDS = 300;
const DEFAULT_JITTER_SECONDS = 30;

/**
 * Cache-aside wrapper for collaborative travel itineraries.
 *
 * - Key format: `itinerary:v1:trip:{tripId}`
 * - TTL: 300s base + 0..30s random jitter (prevents synchronized expiration stampedes)
 * - Invalidation: Active `DEL` on any trip, activity, or collaborator mutation
 * - Cache-miss: Single-flight request coalescing -> DB read -> `SET ... EX ttl`
 * - Failure mode: Fail-open (`BYPASS`) so Redis outages never break itinerary reads
 */
export class ItineraryCache {
  constructor(redisClient, options = {}) {
    this.redis = redisClient;
    this.baseTtlSeconds = options.baseTtlSeconds ?? DEFAULT_BASE_TTL_SECONDS;
    this.jitterSeconds = options.jitterSeconds ?? DEFAULT_JITTER_SECONDS;
    this.inFlight = new Map();
    this.metrics = {
      hits: 0,
      misses: 0,
      coalesced: 0,
      bypasses: 0,
      invalidations: 0,
    };
  }

  static keyForTrip(tripId) {
    return `itinerary:v1:trip:${tripId}`;
  }

  computeTtlSeconds() {
    const jitter = this.jitterSeconds > 0
      ? Math.floor(Math.random() * (this.jitterSeconds + 1))
      : 0;
    return this.baseTtlSeconds + jitter;
  }

  async getOrLoad(tripId, loader) {
    const key = ItineraryCache.keyForTrip(tripId);

    // 1. Attempt cache read (fail-open if Redis is unreachable)
    let redisAvailable = true;
    try {
      const cached = await this.redis.get(key);
      if (cached !== null) {
        this.metrics.hits += 1;
        return {
          data: JSON.parse(cached),
          cacheStatus: 'HIT',
          cacheKey: key,
        };
      }
    } catch {
      redisAvailable = false;
      this.metrics.bypasses += 1;
    }

    if (!redisAvailable) {
      const data = await loader();
      return { data, cacheStatus: 'BYPASS', cacheKey: key };
    }

    // 2. Cache miss with single-flight coalescing to prevent thundering herd
    if (this.inFlight.has(key)) {
      this.metrics.coalesced += 1;
      const data = await this.inFlight.get(key);
      return { data, cacheStatus: 'MISS', cacheKey: key };
    }

    this.metrics.misses += 1;
    const loadPromise = (async () => {
      const data = await loader();
      if (data !== null) {
        const ttl = this.computeTtlSeconds();
        try {
          await this.redis.set(key, JSON.stringify(data), { EX: ttl });
        } catch {
          // Best-effort cache write; fail-open on Redis errors
        }
      }
      return data;
    })();

    this.inFlight.set(key, loadPromise);
    try {
      const data = await loadPromise;
      return { data, cacheStatus: 'MISS', cacheKey: key };
    } finally {
      this.inFlight.delete(key);
    }
  }

  async invalidate(tripId) {
    const key = ItineraryCache.keyForTrip(tripId);
    this.metrics.invalidations += 1;
    try {
      await this.redis.del(key);
    } catch {
      // Fail-open: TTL serves as eventual-consistency fallback if DEL fails
    }
  }
}
