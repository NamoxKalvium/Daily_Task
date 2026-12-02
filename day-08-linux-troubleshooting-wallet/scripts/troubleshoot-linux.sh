#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
mkdir -p /tmp/wallet-logs

echo "=== 0. Simulate orphaned wallet process holding port 4008 ==="
node -e "require('http').createServer((_,r)=>r.end('stale')).listen(4008,'0.0.0.0')" &
STALE_PID=$!
sleep 0.5

echo "=== Attempt to start walletServer on port 4008 (expected EADDRINUSE) ==="
set +e
PORT=4008 node src/walletServer.js >/tmp/wallet-logs/wallet.log 2>&1
START_EXIT=$?
set -e
echo "Startup exit code: $START_EXIT"

echo ""
echo "=== 1. PROCESSES (ps -ef) ==="
ps -ef

echo ""
echo "=== 2. DISK SPACE (df -h) ==="
df -h

echo ""
echo "=== 3. PORTS (ss -tulpn) ==="
ss -tulpn

echo ""
echo "=== 4. PERMISSIONS (ls -la) ==="
ls -la src/walletServer.js /tmp/wallet-logs

echo ""
echo "=== 5. LOGS (tail -n 10 /tmp/wallet-logs/wallet.log) ==="
tail -n 10 /tmp/wallet-logs/wallet.log

echo ""
echo "=== FIX: Terminate stale PID ($STALE_PID) blocking port 4008 and restart ==="
kill "$STALE_PID"
wait "$STALE_PID" 2>/dev/null || true

PORT=4008 node src/walletServer.js >/tmp/wallet-logs/wallet.log 2>&1 &
WALLET_PID=$!
trap 'kill $WALLET_PID 2>/dev/null || true' EXIT
sleep 0.5

echo "=== Verify port 4008 now owned by walletServer (PID $WALLET_PID) ==="
ss -tulpn | grep 4008 || true
tail -n 5 /tmp/wallet-logs/wallet.log

echo ""
echo "=== Verify idempotent wallet API (201 Created -> 200 OK Replay) ==="
curl -sf http://127.0.0.1:4008/api/v1/health
echo ""
curl -sf -X POST http://127.0.0.1:4008/api/v1/wallet/payments \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: pay_linux_check_01" \
  -d '{"recipient":"Cloud Grid Hosting","amountCents":2500}'
echo ""
curl -sf -X POST http://127.0.0.1:4008/api/v1/wallet/payments \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: pay_linux_check_01" \
  -d '{"recipient":"Cloud Grid Hosting","amountCents":2500}'
echo ""
