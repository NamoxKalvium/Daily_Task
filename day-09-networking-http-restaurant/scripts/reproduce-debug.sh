#!/usr/bin/env sh
set -eu

CERT_DIR="/tmp/day09-certs"
PORT="4443"
HOST="127.0.0.1"
API_HOST="api.bistro.local"
SERVER_PID=""

cleanup() {
  if [ -n "$SERVER_PID" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  rm -rf "$CERT_DIR"
}
trap cleanup EXIT INT TERM

mkdir -p "$CERT_DIR"

echo "=== 0. GENERATE SELF-SIGNED TLS CERT (SAN: DNS:$API_HOST) ==="
openssl req -x509 -newkey rsa:2048 -nodes \
  -keyout "$CERT_DIR/key.pem" \
  -out "$CERT_DIR/cert.pem" \
  -days 1 \
  -subj "/CN=$API_HOST" \
  -addext "subjectAltName=DNS:$API_HOST,IP:127.0.0.1" >/dev/null 2>&1

echo "=== 1. DNS RESOLUTION ==="
node -e "import('node:dns/promises').then(d => d.lookup('localhost', { all: true }).then(r => console.log('dns.lookup(localhost):', JSON.stringify(r))))"

echo ""
echo "=== 2. START RESERVATION SERVER (HTTPS :$PORT, ALLOWED_ORIGINS=https://reserve.bistro.local) ==="
PORT="$PORT" HOST="$HOST" TLS_CERT_PATH="$CERT_DIR/cert.pem" TLS_KEY_PATH="$CERT_DIR/key.pem" \
  node src/reservationServer.js &
SERVER_PID=$!
sleep 0.5

echo ""
echo "=== 3. TCP + TLS HANDSHAKE CHECK (curl -sv --cacert) ==="
curl -sS -D - -o /dev/null --cacert "$CERT_DIR/cert.pem" \
  --resolve "$API_HOST:$PORT:$HOST" \
  "https://$API_HOST:$PORT/health"

echo ""
echo "=== 4. REPRODUCE FAILURE: CORS PREFLIGHT FROM http://localhost:5173 ==="
curl -sS -i --cacert "$CERT_DIR/cert.pem" \
  --resolve "$API_HOST:$PORT:$HOST" \
  -X OPTIONS \
  -H "Origin: http://localhost:5173" \
  -H "Access-Control-Request-Method: POST" \
  -H "Access-Control-Request-Headers: content-type,x-idempotency-key" \
  "https://$API_HOST:$PORT/api/v1/reservations"
echo ""

echo ""
echo "=== 5. APPLY FIX: RESTART WITH ALLOWED_ORIGINS=https://reserve.bistro.local,http://localhost:5173 ==="
kill "$SERVER_PID"
wait "$SERVER_PID" 2>/dev/null || true

PORT="$PORT" HOST="$HOST" TLS_CERT_PATH="$CERT_DIR/cert.pem" TLS_KEY_PATH="$CERT_DIR/key.pem" \
  ALLOWED_ORIGINS="https://reserve.bistro.local,http://localhost:5173" \
  node src/reservationServer.js &
SERVER_PID=$!
sleep 0.5

echo ""
echo "=== 6. VERIFY FIXED CORS PREFLIGHT (204 No Content) ==="
curl -sS -i --cacert "$CERT_DIR/cert.pem" \
  --resolve "$API_HOST:$PORT:$HOST" \
  -X OPTIONS \
  -H "Origin: http://localhost:5173" \
  -H "Access-Control-Request-Method: POST" \
  -H "Access-Control-Request-Headers: content-type,x-idempotency-key" \
  "https://$API_HOST:$PORT/api/v1/reservations"

echo ""
echo "=== 7. VERIFY AVAILABILITY & RESERVATION LIFECYCLE ==="
echo "--- GET /api/v1/availability?date=2026-12-03&partySize=4 (200 OK) ---"
curl -sS --cacert "$CERT_DIR/cert.pem" --resolve "$API_HOST:$PORT:$HOST" \
  -H "Origin: http://localhost:5173" \
  "https://$API_HOST:$PORT/api/v1/availability?date=2026-12-03&partySize=4"
echo ""

echo "--- POST /api/v1/reservations (partySize=4 -> 201 Created) ---"
CREATE_RESP=$(curl -sS --cacert "$CERT_DIR/cert.pem" --resolve "$API_HOST:$PORT:$HOST" \
  -X POST \
  -H "Origin: http://localhost:5173" \
  -H "Content-Type: application/json" \
  -H "X-Idempotency-Key: res-key-01" \
  -d '{"guestName":"Amina","date":"2026-12-03","slot":"19:30","partySize":4}' \
  "https://$API_HOST:$PORT/api/v1/reservations")
echo "$CREATE_RESP"

RES_ID=$(node -e "const d = JSON.parse(process.argv[1]); console.log(d.reservation.id);" "$CREATE_RESP")

echo "--- POST /api/v1/reservations (partySize=10 -> 400 Bad Request) ---"
curl -sS --cacert "$CERT_DIR/cert.pem" --resolve "$API_HOST:$PORT:$HOST" \
  -X POST \
  -H "Origin: http://localhost:5173" \
  -H "Content-Type: application/json" \
  -d '{"guestName":"Liam","date":"2026-12-03","slot":"19:30","partySize":10}' \
  "https://$API_HOST:$PORT/api/v1/reservations"
echo ""

echo "--- POST /api/v1/reservations (partySize=8 twice -> 201 then 409 Conflict) ---"
curl -sS --cacert "$CERT_DIR/cert.pem" --resolve "$API_HOST:$PORT:$HOST" \
  -X POST \
  -H "Origin: http://localhost:5173" \
  -H "Content-Type: application/json" \
  -d '{"guestName":"Noah","date":"2026-12-03","slot":"19:30","partySize":8}' \
  "https://$API_HOST:$PORT/api/v1/reservations"
echo ""
curl -sS --cacert "$CERT_DIR/cert.pem" --resolve "$API_HOST:$PORT:$HOST" \
  -X POST \
  -H "Origin: http://localhost:5173" \
  -H "Content-Type: application/json" \
  -d '{"guestName":"Maya","date":"2026-12-03","slot":"19:30","partySize":2}' \
  "https://$API_HOST:$PORT/api/v1/reservations"
echo ""

echo "--- DELETE /api/v1/reservations/$RES_ID inside 2h cutoff -> 409 Conflict ---"
curl -sS --cacert "$CERT_DIR/cert.pem" --resolve "$API_HOST:$PORT:$HOST" \
  -X DELETE \
  -H "Origin: http://localhost:5173" \
  -H "X-Simulated-Now: 2026-12-03T18:15:00Z" \
  "https://$API_HOST:$PORT/api/v1/reservations/$RES_ID"
echo ""

echo "--- DELETE /api/v1/reservations/$RES_ID outside 2h cutoff -> 200 OK ---"
curl -sS --cacert "$CERT_DIR/cert.pem" --resolve "$API_HOST:$PORT:$HOST" \
  -X DELETE \
  -H "Origin: http://localhost:5173" \
  -H "X-Simulated-Now: 2026-12-03T16:00:00Z" \
  "https://$API_HOST:$PORT/api/v1/reservations/$RES_ID"
echo ""
