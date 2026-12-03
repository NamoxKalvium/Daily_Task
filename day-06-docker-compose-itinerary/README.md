# Day 6 – Docker Compose & Dependencies (Travel Itinerary Planner)

Multi-container Docker Compose setup for a **travel itinerary planner** (`api` + `mongo`) featuring environment variable configuration, a named volume for saved trips & collaborative itinerary items, container health checks, and `service_healthy` dependency readiness.

## Compose Architecture

- **`mongo` (`mongo:7`)**:
  - Uses environment variables (`MONGO_INITDB_ROOT_USERNAME`, `MONGO_INITDB_ROOT_PASSWORD`, `MONGO_INITDB_DATABASE`) from `.env` (see `.env.example`).
  - Persists `trips` and `itinerary_items` in named volume `itinerary_mongo_data:/data/db`.
  - Health check runs `mongosh --quiet --eval "db.adminCommand('ping').ok"` every `5s`.
- **`api` (Node.js 22 + Express + Mongoose)**:
  - Built from `Dockerfile` (`node:22-alpine`).
  - Uses `depends_on: { mongo: { condition: service_healthy } }` so the API waits until MongoDB accepts authenticated commands before calling `mongoose.connect()`.
  - Exposes `GET /api/v1/health`, `POST /api/v1/trips`, `GET /api/v1/trips`, `POST /api/v1/trips/:tripId/items`, and `GET /api/v1/trips/:tripId`.

## Trade-Off Note

Using `depends_on` with `condition: service_healthy` and a `mongosh` healthcheck adds ~5–10 seconds to cold-start time and spawns a `mongosh` process every 5 seconds, but prevents Mongoose startup crash-loops (`ECONNREFUSED`) when MongoDB is still initializing users on an empty volume. Similarly, using a single-node `mongo:7` container with a named volume is ideal for local development and persistence across `docker compose down`, whereas production collaborative editing (real-time conflict resolution or change streams) would trade this simplicity for a MongoDB replica set.

## Run & Verify

```bash
cp .env.example .env
bash scripts/verify-compose.sh
```

## Verification Output (`scripts/verify-compose.sh`)

- Both `mongo` (`mongo:7`) and `api` reached `Healthy` state via `docker compose up -d --build --wait`.
- Saved trip `Kyoto Autumn Rail` (`_id: 6b0faccbf585b181e890eb89`) and collaborative item `Fushimi Inari early hike` (`addedBy: bob@trip.dev`) were written, containers were destroyed (`docker compose down`), restarted (`docker compose up -d --wait` → `Healthy` in `10.7s`), and read back intact from `itinerary_mongo_data`:

```json
{
  "trip": {
    "_id": "6b0faccbf585b181e890eb89",
    "title": "Kyoto Autumn Rail",
    "city": "Kyoto",
    "countryCode": "JP",
    "collaborators": [
      { "email": "alice@trip.dev", "role": "owner" },
      { "email": "bob@trip.dev", "role": "editor" }
    ]
  },
  "items": [
    {
      "_id": "6b0faccbf585b181e890eb8c",
      "tripId": "6b0faccbf585b181e890eb89",
      "dayNumber": 2,
      "category": "activity",
      "title": "Fushimi Inari early hike",
      "addedBy": "bob@trip.dev"
    }
  ]
}
```
