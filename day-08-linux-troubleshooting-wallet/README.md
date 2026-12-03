# Day 8 – Linux Troubleshooting (Digital Wallet Simulator)

Linux shell troubleshooting runbook and reproducible simulation (`scripts/troubleshoot-linux.sh`) for a **Digital Wallet Simulator** (`src/walletServer.js` — transaction ledger + idempotent payments) that fails to bind to port `4008` due to an orphaned process (`EADDRINUSE`).

## 5 Linux Commands Used

1. **Processes — `ps -ef`**
   Inspects running processes, parent PIDs (`PPID`), and command lines to spot orphaned `node` workers.
2. **Disk — `df -h`**
   Verifies free filesystem space (`/`, `/tmp`, `/work`) so ledger logs or WAL writes aren't failing due to `ENOSPC`.
3. **Ports — `ss -tulpn`**
   Lists listening TCP/UDP sockets and maps `0.0.0.0:4008` directly to the owning process (`users:(("node",pid=15,fd=18))`).
4. **Permissions — `ls -la src/walletServer.js /tmp/wallet-logs`**
   Confirms read/write permissions on the service entrypoint and log directory (`drwxr-xr-x`, `-rw-r--r--`).
5. **Logs — `tail -n 10 /tmp/wallet-logs/wallet.log`**
   Reads structured JSON error logs confirming `listen EADDRINUSE: address already in use 0.0.0.0:4008`.

## Troubleshooting Flow Diagram

```mermaid
flowchart TD
    Fail["walletServer.js exits (code 1)"] --> Logs["5. tail -n 10 /tmp/wallet-logs/wallet.log -> EADDRINUSE :4008"]
    Logs --> Ports["3. ss -tulpn -> PID 15 listening on 0.0.0.0:4008"]
    Ports --> Procs["1. ps -ef -> Confirm PID 15 is stale process"]
    Procs --> DiskPerm["2. df -h & 4. ls -la -> Verify disk & log permissions"]
    DiskPerm --> Fix["kill 15 && restart walletServer.js"]
    Fix --> Verify["ss -tulpn (PID 36) + POST /api/v1/wallet/payments (Idempotency-Key)"]
```

## Digital Wallet Idempotent API Example

```http
POST /api/v1/wallet/payments HTTP/1.1
Content-Type: application/json
Idempotency-Key: pay_linux_check_01

{"recipient":"Cloud Grid Hosting","amountCents":2500}
```

- First call → `201 Created`: `{"outcome":"created","balanceCents":147500,...}`
- Retry with same `Idempotency-Key` → `200 OK`: `{"outcome":"idempotent_replay","balanceCents":147500,...}`

## Verification Evidence (`node:22-alpine` Linux Container)

Executed via:
```bash
docker run --rm -v "$PWD:/work" -w /work node:22-alpine sh -c "apk add --no-cache iproute2 curl procps >/dev/null && sh scripts/troubleshoot-linux.sh"
```

Observed output:
```text
=== Attempt to start walletServer on port 4008 (expected EADDRINUSE) ===
Startup exit code: 1

=== 1. PROCESSES (ps -ef) ===
root          15       1  3 05:35 ?        00:00:00 node -e require('http').createServer((_,r)=>r.end('stale')).listen(4008,'0.0.0.0')

=== 2. DISK SPACE (df -h) ===
overlay                 452.1G      4.1G    425.0G   1% /
/run/host_mark/Users    460.4G    157.7G    302.6G  34% /work

=== 3. PORTS (ss -tulpn) ===
tcp   LISTEN 0      511          0.0.0.0:4008      0.0.0.0:*    users:(("node",pid=15,fd=18))

=== 4. PERMISSIONS (ls -la) ===
-rw-r--r--    1 root     root          3651 Dec  2 05:34 src/walletServer.js
-rw-r--r--    1 root     root           156 Dec  2 05:35 wallet.log

=== 5. LOGS (tail -n 10 /tmp/wallet-logs/wallet.log) ===
{"timestamp":"2026-12-02T05:35:09.581Z","level":"error","code":"EADDRINUSE","message":"listen EADDRINUSE: address already in use 0.0.0.0:4008","port":4008}

=== FIX: Terminate stale PID (15) blocking port 4008 and restart ===
=== Verify port 4008 now owned by walletServer (PID 36) ===
tcp   LISTEN 0      511          0.0.0.0:4008      0.0.0.0:*    users:(("node",pid=36,fd=18))
{"timestamp":"2026-12-02T05:35:09.624Z","level":"info","event":"wallet_service_started","pid":36,"port":4008}

=== Verify idempotent wallet API (201 Created -> 200 OK Replay) ===
{"status":"ok","service":"digital-wallet-simulator","pid":36,"port":4008}
{"outcome":"created","balanceCents":147500,"transaction":{"id":"tx_79715406","recipient":"Cloud Grid Hosting","amountCents":2500,"idempotencyKey":"pay_linux_check_01","createdAt":"2026-12-02T05:35:10.113Z"}}
{"outcome":"idempotent_replay","balanceCents":147500,"transaction":{"id":"tx_79715406","recipient":"Cloud Grid Hosting","amountCents":2500,"idempotencyKey":"pay_linux_check_01","createdAt":"2026-12-02T05:35:10.113Z"}}
```
