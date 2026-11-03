#!/usr/bin/env bash
# Live multi-process reliability harness. Runs the BUILT api + worker as real OS processes
# against the TEST database and a PRIVATE redis-server on port 6391 (never the shared one),
# with a local SMTP sink (no real email leaves the machine).
# Usage: harness.sh <scenario> ; scenarios share helpers below.
set -u
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
S=$HERE/.run; mkdir -p $S
R=$(cd $HERE/../.. && pwd)
A=$R/apps/api
RP=6391
export DATABASE_URL="postgresql://reachinbox:reachinbox@localhost:5432/reachinbox_test?schema=public"
export REDIS_URL="redis://localhost:$RP/0" ETHEREAL_HOST=127.0.0.1 ETHEREAL_PORT=2526
export ETHEREAL_USER=live@test.local ETHEREAL_PASS=x SMTP_ALLOWED_HOSTS=127.0.0.1
export API_PORT=4100 API_BASE_URL=http://localhost:4100 WEB_BASE_URL=http://localhost:5173
export EMAIL_QUEUE_NAME=email-rel NOTIFICATION_QUEUE_NAME=notify-rel LOG_LEVEL=info
export EMAIL_JOB_ATTEMPTS=${EMAIL_JOB_ATTEMPTS:-5} EMAIL_JOB_BACKOFF_MS=${EMAIL_JOB_BACKOFF_MS:-2000}
export MIN_DELAY_BETWEEN_EMAILS_SECONDS=${MIN_DELAY_BETWEEN_EMAILS_SECONDS:-2}
export MAX_EMAILS_PER_HOUR_PER_SENDER=${MAX_EMAILS_PER_HOUR_PER_SENDER:-100}
export RATE_LIMIT_WINDOW_MS=${RATE_LIMIT_WINDOW_MS:-3600000}
export SHUTDOWN_TIMEOUT_MS=15000
PSQL="psql -tAq postgresql://reachinbox:reachinbox@localhost:5432/reachinbox_test"
RC="redis-cli -p $RP"

log() { echo "[$(date +%T)] $*"; }
redis_up() {
  mkdir -p $S/redis
  redis-server --port $RP --daemonize yes --appendonly yes --appendfsync always \
    --maxmemory-policy noeviction --dir $S/redis --logfile $S/redis/redis.log
  for _ in $(seq 1 50); do [ "$($RC ping 2>/dev/null)" = PONG ] && return; sleep 0.2; done
}
redis_down() { $RC shutdown 2>/dev/null; sleep 0.5; }
start_api() { [ "$(nproc_ api)" != 0 ] && echo "!! api already running"; (cd $A && setsid node dist/server.js >> $S/api.log 2>&1 < /dev/null & echo $! > $S/api.pid)
  for _ in $(seq 1 50); do curl -s -o /dev/null localhost:4100/health && return; sleep 0.2; done; }
start_worker() { [ "$(nproc_ worker)" != 0 ] && echo "!! worker already running"; (cd $A && setsid node dist/worker.js >> $S/worker.log 2>&1 < /dev/null & echo $! > $S/worker.pid); sleep 2; }
pat() { case $1 in api) echo 'node dist/server[.]js';; worker) echo 'node dist/worker[.]js';; sink) echo 'src/test/smtp-sink[.]ts';; esac; }
pids() { pgrep -f "$(pat $1)"; }
pidof_() { pgrep -xf "$(pat $1)" | head -1; }
kill9() { pkill -9 -f "$(pat $1)"; sleep 0.5; pgrep -f "$(pat $1)" >/dev/null && echo "!! $1 still alive"; }
nproc_() { pgrep -fc "$(pat $1)"; }
term() { local p; p=$(pidof_ $1); [ -z "$p" ] && { echo "!! $1 not running"; return 1; }; kill -TERM $p; for _ in $(seq 1 100); do kill -0 $p 2>/dev/null || return 0; sleep 0.2; done; echo "!! $1 did not exit"; }
start_sink() { (cd $A && setsid npx tsx src/test/smtp-sink.ts 2526 $S/sink.log > $S/sink.out 2>&1 < /dev/null & echo $! > $S/sink.pid); sleep 3; }
stop_all() { for p in api worker sink; do pkill -9 -f "$(pat $p)"; done; sleep 0.5; redis_down; }

fresh() {
  stop_all
  rm -rf $S/redis $S/*.log; : > $S/sink.log
  $PSQL -c 'TRUNCATE "User" CASCADE'
  redis_up; start_sink
  OUT=$(cd $A && npx tsx src/test/mint-session.ts 2>/dev/null | tail -1)
  COOKIE=$(echo "$OUT" | python3 -c "import json,sys;print(json.load(sys.stdin)['cookie'])")
  SID=$(echo "$OUT" | python3 -c "import json,sys;print(json.load(sys.stdin)['senderId'])")
  $PSQL -c "update \"SenderAccount\" set \"minDelayMs\"=${MIN_DELAY_BETWEEN_EMAILS_SECONDS}000, \"hourlyLimit\"=${MAX_EMAILS_PER_HOUR_PER_SENDER} where id='$SID'"
}

iso() { python3 -c "import datetime,sys;print((datetime.datetime.now(datetime.timezone.utc)+datetime.timedelta(seconds=float(sys.argv[1]))).isoformat())" "$1"; }
# schedule <key> <n> <startOffsetSec> <delaySec> [prefix]
schedule() {
  local body; body=$(python3 -c "import json,sys;print(json.dumps({'senderAccountId':sys.argv[1],'subject':'Reliability','body':'x','recipients':[f'{sys.argv[5]}{i}@example.com' for i in range(int(sys.argv[2]))],'startAt':sys.argv[3],'delayBetweenEmailsSeconds':int(sys.argv[4]),'hourlyLimit':1000}))" "$SID" "$2" "$(iso $3)" "$4" "${5:-r}")
  curl -s -w ' HTTP=%{http_code}' -X POST localhost:4100/api/emails/schedule -H "Cookie: $COOKIE" \
    -H 'Origin: http://localhost:5173' -H 'Content-Type: application/json' -H "Idempotency-Key: rel-key-$1" -d "$body"
}
status() { $PSQL -c 'select status||'"'"'='"'"'||count(*) from "ScheduledEmail" group by status order by 1' | tr '\n' ' '; }
pending() { $PSQL -c "select count(*) from \"ScheduledEmail\" where status in ('SCHEDULED','PROCESSING')"; }
wait_done() { for _ in $(seq 1 ${1:-300}); do [ "$(pending)" = 0 ] && return 0; sleep 1; done; return 1; }
sink_total() { wc -l < $S/sink.log; }
sink_dupes() { python3 -c "
import json,collections
c=collections.Counter(tuple(json.loads(l)['to']) for l in open('$S/sink.log'))
print(sum(1 for v in c.values() if v>1))"; }
plain() { sed 's/\x1b\[[0-9;]*m//g' "$@"; }
errors_in_logs() { plain $S/api.log $S/worker.log | grep -E ' (ERROR|FATAL) |unhandled|uncaught' -A6 | cut -c1-200 | head -${1:-40}; }

late() { $PSQL -c "select '$1 lateness(s) min/max: '||round(min(extract(epoch from \"sendAttemptAt\"-\"scheduledAt\"))::numeric,1)||' / '||round(max(extract(epoch from \"sendAttemptAt\"-\"scheduledAt\"))::numeric,1) from \"ScheduledEmail\" where recipient like '$1%'"; }
