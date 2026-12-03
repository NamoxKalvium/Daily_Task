#!/usr/bin/env bash
set -euo pipefail

DOCKER_BIN="/Applications/Docker.app/Contents/Resources/bin/docker"
cd "$(dirname "$0")/.."

echo "=== 1. Starting Compose stack (waiting for healthchecks) ==="
"$DOCKER_BIN" compose up -d --build --wait

echo "=== 2. Service status ==="
"$DOCKER_BIN" compose ps

echo "=== 3. Health endpoint ==="
curl -sf http://127.0.0.1:3006/api/v1/health
echo ""

echo "=== 4. Creating saved trip + collaborative itinerary item ==="
TRIP_RES=$(curl -sf -X POST http://127.0.0.1:3006/api/v1/trips \
  -H "Content-Type: application/json" \
  -d '{
    "title": "Kyoto Autumn Rail",
    "city": "Kyoto",
    "countryCode": "JP",
    "startDate": "2026-11-10T00:00:00Z",
    "endDate": "2026-11-16T00:00:00Z",
    "collaborators": [
      {"email": "alice@trip.dev", "role": "owner"},
      {"email": "bob@trip.dev", "role": "editor"}
    ]
  }')
echo "$TRIP_RES"

TRIP_ID=$(node -e "console.log(JSON.parse(process.argv[1]).trip._id)" "$TRIP_RES")

ITEM_RES=$(curl -sf -X POST "http://127.0.0.1:3006/api/v1/trips/${TRIP_ID}/items" \
  -H "Content-Type: application/json" \
  -d '{
    "dayNumber": 2,
    "category": "activity",
    "title": "Fushimi Inari early hike",
    "addedBy": "bob@trip.dev"
  }')
echo "$ITEM_RES"

echo "=== 5. Tearing down containers (preserving named volume itinerary_mongo_data) ==="
"$DOCKER_BIN" compose down

echo "=== 6. Restarting Compose stack ==="
"$DOCKER_BIN" compose up -d --wait

echo "=== 7. Verifying persisted trip & collaborative item after restart ==="
curl -sf "http://127.0.0.1:3006/api/v1/trips/${TRIP_ID}"
echo ""

echo "=== 8. Cleaning up containers ==="
"$DOCKER_BIN" compose down
