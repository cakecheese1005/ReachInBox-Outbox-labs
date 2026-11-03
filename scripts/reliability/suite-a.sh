#!/usr/bin/env bash
# Scenarios 2, 4, 5, 6, 7 with real processes. MIN_DELAY=2s, limit 100/h.
source "$(dirname "${BASH_SOURCE[0]}")/harness.sh"
pgconns() { $PSQL -c "select count(*) from pg_stat_activity where datname='reachinbox_test'"; }

echo "===== S2: 10 emails, min-delay spacing (sender min delay 2s, requested 0s)"
fresh; start_api; start_worker
log "schedule: $(schedule s2 10 3 0 ten | cut -c1-80)"
wait_done 120 && log "done: $(status)"
$PSQL -c "select round(extract(epoch from \"sendAttemptAt\" - lag(\"sendAttemptAt\") over (order by \"sendAttemptAt\"))::numeric,2) from \"ScheduledEmail\" order by \"sendAttemptAt\"" | tail -n +2 | tr '\n' ' ' | sed 's/^/gaps(s): /'; echo
log "sink=$(sink_total) dupes=$(sink_dupes) first-send-vs-scheduled: $($PSQL -c "select round(extract(epoch from min(\"sendAttemptAt\")-min(\"scheduledAt\"))::numeric,2) from \"ScheduledEmail\"")s"

echo "===== S7: duplicate requests / idempotency (same key x5 concurrently, then different body)"
for i in 1 2 3 4 5; do (schedule dup-key 3 600 0 dup > $S/dup$i.out) & done; wait
for i in 1 2 3 4 5; do grep -o '"campaignId":"[^"]*"\|HTTP=[0-9]*' $S/dup$i.out | tr '\n' ' '; echo; done | sort | uniq -c
log "different body same key: $(schedule dup-key 4 600 0 dup | grep -o 'HTTP=[0-9]*\|"code":"[A-Z_]*"' | tr '\n' ' ')"
log "rows for dup campaign: $($PSQL -c "select count(*) from \"ScheduledEmail\" where recipient like 'dup%'")  jobs: $($RC zcard bull:email-rel:delayed)"

echo "===== S4: API restart (kill -9 right after scheduling, then restart)"
log "schedule: $(schedule s4 5 12 0 apirestart | grep -o 'HTTP=[0-9]*')"
kill9 api; log "api killed -9; health=$(curl -s -o /dev/null -w '%{http_code}' localhost:4100/health)"
sleep 2; start_api; log "api restarted; health=$(curl -s -o /dev/null -w '%{http_code}' localhost:4100/health/ready)"
plain $S/api.log | grep -A4 -i "reconcil" | tail -6 | cut -c1-160
log "replay after restart: $(schedule s4 5 12 0 apirestart | grep -o 'HTTP=[0-9]*\|"replayed":[a-z]*' | tr '\n' ' ')"
for _ in $(seq 1 60); do [ "$($PSQL -c "select count(*) from \"ScheduledEmail\" where recipient like 'apirestart%' and status='SCHEDULED'")" = 0 ] && break; sleep 1; done
log "apirestart rows: $($PSQL -c "select status||'='||count(*) from \"ScheduledEmail\" where recipient like 'apirestart%' group by status" | tr '\n' ' ') sink=$(grep -c apirestart $S/sink.log) dupes=$(sink_dupes)"

echo "===== S5a: worker crash (kill -9 mid-run) with 15 emails @2s"
B=$(sink_total)
log "schedule: $(schedule s5 15 2 0 wcrash | grep -o 'HTTP=[0-9]*')"
sleep 11; log "before kill: sent=$(grep -c wcrash $S/sink.log)"; kill9 worker
sleep 6; log "while down: sent=$(grep -c wcrash $S/sink.log) db=$($PSQL -c "select status||'='||count(*) from \"ScheduledEmail\" where recipient like 'wcrash%' group by status" | tr '\n' ' ')"
start_worker
log "worker procs while down: $(nproc_ worker)"
for _ in $(seq 1 120); do [ "$($PSQL -c "select count(*) from \"ScheduledEmail\" where recipient like 'wcrash%' and status in ('SCHEDULED','PROCESSING')")" = 0 ] && break; sleep 1; done
log "after restart: db=$($PSQL -c "select status||'='||count(*) from \"ScheduledEmail\" where recipient like 'wcrash%' group by status" | tr '\n' ' ') sink=$(grep -c wcrash $S/sink.log) dupes=$(sink_dupes)"
$PSQL -c "select recipient, \"errorMessage\" from \"ScheduledEmail\" where recipient like 'wcrash%' and status='FAILED'" | cut -c1-200

echo "===== S5b: worker graceful stop (SIGTERM mid-run)"
log "schedule: $(schedule s5b 6 1 0 wterm | grep -o 'HTTP=[0-9]*')"
sleep 5; T0=$(date +%s.%N); term worker; T1=$(date +%s.%N)
log "worker exited after $(python3 -c "print(round($T1-$T0,2))")s; shutdown log: $(plain $S/worker.log | grep -E 'shutdown|closed' | tail -4 | cut -c15-80 | tr '\n' '|')"
log "processing rows left behind: $($PSQL -c "select count(*) from \"ScheduledEmail\" where status='PROCESSING'")"
start_worker
for _ in $(seq 1 60); do [ "$($PSQL -c "select count(*) from \"ScheduledEmail\" where recipient like 'wterm%' and status in ('SCHEDULED','PROCESSING')")" = 0 ] && break; sleep 1; done
log "wterm: db=$($PSQL -c "select status||'='||count(*) from \"ScheduledEmail\" where recipient like 'wterm%' group by status" | tr '\n' ' ') sink=$(grep -c wterm $S/sink.log) dupes=$(sink_dupes)"

echo "===== S6a: Redis restart (clean shutdown, AOF kept) while jobs are delayed"
log "schedule: $(schedule s6 6 15 0 rrestart | grep -o 'HTTP=[0-9]*')"
log "delayed before: $($RC zcard bull:email-rel:delayed)"; redis_down
log "redis down; api ready=$(curl -s -o /dev/null -w '%{http_code}' localhost:4100/health/ready)"
log "schedule while redis down: $(schedule s6down 2 5 0 rdown | grep -o 'HTTP=[0-9]*\|"code":"[A-Z_]*"' | tr '\n' ' ')"
sleep 4; redis_up; sleep 3; log "redis back; delayed after: $($RC zcard bull:email-rel:delayed); api ready=$(curl -s -o /dev/null -w '%{http_code}' localhost:4100/health/ready)"
log "retry the failed request with same key: $(schedule s6down 2 5 0 rdown | grep -o 'HTTP=[0-9]*')"
for _ in $(seq 1 90); do [ "$(pending)" = 0 ] && break; sleep 1; done
log "rrestart/rdown: $($PSQL -c "select substr(recipient,1,5)||':'||status||'='||count(*) from \"ScheduledEmail\" where recipient like 'rrest%' or recipient like 'rdown%' group by substr(recipient,1,5), status order by 1" | tr '\n' ' ') dupes=$(sink_dupes)"
late rrest; late rdown

echo "===== S6b: Redis loses ALL data (restart with empty dir) → reconciliation from Postgres"
log "schedule: $(schedule s6b 5 20 0 rlost | grep -o 'HTTP=[0-9]*')"
redis_down; rm -rf $S/redis; redis_up; log "redis restarted EMPTY: keys=$($RC dbsize)"
sleep 4; log "after reconnect: delayed=$($RC zcard bull:email-rel:delayed)"
plain $S/worker.log | grep -A5 -i "reconcil" | tail -8 | cut -c1-160
for _ in $(seq 1 90); do [ "$(pending)" = 0 ] && break; sleep 1; done
log "rlost: $($PSQL -c "select status||'='||count(*) from \"ScheduledEmail\" where recipient like 'rlost%' group by status" | tr '\n' ' ') sink=$(grep -c rlost $S/sink.log) dupes=$(sink_dupes)"
late rlost

echo "===== connections & errors"
log "redis clients=$($RC client list | wc -l) pg conns=$(pgconns)"
log "final: $(status) sink=$(sink_total) dupes=$(sink_dupes)"
echo "error-level log lines:"; errors_in_logs
term api; term worker; log "api+worker exited cleanly: $(plain $S/api.log $S/worker.log | grep -c 'shutdown complete')"
stop_all
