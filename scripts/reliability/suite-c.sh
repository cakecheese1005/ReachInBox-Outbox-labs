#!/usr/bin/env bash
# Scenario 3: 1,000 emails end-to-end to the LOCAL SMTP sink (nothing leaves the machine).
# Also kills the worker -9 once mid-run to show a large batch survives a crash.
export MIN_DELAY_BETWEEN_EMAILS_SECONDS=0 MAX_EMAILS_PER_HOUR_PER_SENDER=1000
source "$(dirname "${BASH_SOURCE[0]}")/harness.sh"
fresh; start_api; start_worker
T0=$(date +%s.%N)
log "schedule 1000: $(schedule s3 1000 2 0 bulk | grep -o 'HTTP=[0-9]*\|"total":[0-9]*\|"count":[0-9]*' | tr '\n' ' ') in $(python3 -c "print(round($(date +%s.%N)-$T0,2))")s"
log "rows=$($PSQL -c 'select count(*) from "ScheduledEmail"') delayed jobs=$($RC zcard bull:email-rel:delayed)"
for _ in $(seq 1 120); do [ "$(sink_total)" -ge 300 ] && break; sleep 0.5; done
log "sent so far $(sink_total) → kill -9 worker"; kill9 worker; sleep 3; start_worker
wait_done 600 && log "all done in $(python3 -c "print(round($(date +%s.%N)-$T0,1))")s: $(status)"
log "sink=$(sink_total) dupes=$(sink_dupes) jobs: completed=$($RC zcard bull:email-rel:completed) failed=$($RC zcard bull:email-rel:failed)"
$PSQL -c "select recipient||' '||left(coalesce(\"errorMessage\",''),150) from \"ScheduledEmail\" where status='FAILED'"
echo "errors:"; errors_in_logs 20
log "redis clients=$($RC client list | wc -l) pg=$($PSQL -c "select count(*) from pg_stat_activity where datname='reachinbox_test'")"
term api; term worker; stop_all
