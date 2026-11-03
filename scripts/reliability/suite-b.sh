#!/usr/bin/env bash
# Scenarios 1, 7 (fixed body), 8, 9, 10 (FAKE Slack), 15 with real processes.
# Time-scaled rate limit: 3 emails per 20 s window, min delay 1 s.
export RATE_LIMIT_WINDOW_MS=20000 MAX_EMAILS_PER_HOUR_PER_SENDER=3 MIN_DELAY_BETWEEN_EMAILS_SECONDS=1
export SLACK_CLIENT_ID=fake-client SLACK_CLIENT_SECRET=fake-secret SLACK_REDIRECT_URI=https://tunnel.example.test/auth/slack/callback
export SLACK_API_BASE_URL=http://127.0.0.1:2599/api SLACK_AUTHORIZE_URL=http://127.0.0.1:2599/oauth/v2/authorize SLACK_NOTIFY_DEBOUNCE_MS=2000
source "$(dirname "${BASH_SOURCE[0]}")/harness.sh"
fresh
: > $S/slack.log
(cd $A && setsid npx tsx src/test/fake-slack-server.ts 2599 $S/slack.log > $S/slack.out 2>&1 < /dev/null &)
sleep 3
(cd $A && npx tsx $HERE/connect-fake-slack.mts 2>&1 | tail -1)
start_api; start_worker

echo "===== S1: one email 2 minutes in the future"
log "schedule: $(schedule s1 1 120 0 single | grep -o 'HTTP=[0-9]*')"
ID=$($PSQL -c "select id from \"ScheduledEmail\" where recipient like 'single%'")
python3 - <<EOF
import subprocess,time
score=float(subprocess.check_output(['redis-cli','-p','6391','zscore','bull:email-rel:delayed','$ID']).decode() or 0)
print(f"[job] state=delayed due in {round(score/4096/1000-time.time(),1)} s (jobId = row id {'$ID'[:8]}…)")
EOF

echo "===== S8/S9/S10: 7 emails at limit 3/window → 3+3+1 across windows, none dropped, one alert per window"
log "schedule: $(schedule s8 7 2 0 rl | grep -o 'HTTP=[0-9]*')"
for _ in $(seq 1 90); do [ "$($PSQL -c "select count(*) from \"ScheduledEmail\" where recipient like 'rl%' and status in ('SCHEDULED','PROCESSING')")" = 0 ] && break; sleep 1; done
log "rl: $($PSQL -c "select status||'='||count(*) from \"ScheduledEmail\" where recipient like 'rl%' group by status" | tr '\n' ' ') sink=$(grep -c '"rl' $S/sink.log) dupes=$(sink_dupes)"
$PSQL -c "select to_char(\"sendAttemptAt\",'HH24:MI:SS') || ' window=' || (floor(extract(epoch from \"sendAttemptAt\")*1000/20000))::bigint % 1000 || ' rescheduled=' || \"rescheduleCount\" || ' retries=' || \"retryCount\" from \"ScheduledEmail\" where recipient like 'rl%' order by \"sendAttemptAt\""
log "slack calls (FAKE Slack server): $(wc -l < $S/slack.log)"; cut -c1-230 $S/slack.log

echo "===== S7: 5 concurrent identical requests (same key, identical body)"
BODY=$(python3 -c "import json;print(json.dumps({'senderAccountId':'$SID','subject':'Dup','body':'x','recipients':['d1@example.com','d2@example.com'],'startAt':'$(iso 900)','delayBetweenEmailsSeconds':0,'hourlyLimit':100}))")
for i in 1 2 3 4 5; do (curl -s -w ' HTTP=%{http_code}' -X POST localhost:4100/api/emails/schedule -H "Cookie: $COOKIE" -H 'Origin: http://localhost:5173' -H 'Content-Type: application/json' -H 'Idempotency-Key: rel-key-same-body' -d "$BODY" > $S/same$i.out) & done; wait
for i in 1 2 3 4 5; do grep -o '"campaign":{"id":"[^"]*"\|HTTP=[0-9]*' $S/same$i.out | tr '\n' ' '; echo; done | sort | uniq -c
log "rows: $($PSQL -c "select count(*) from \"ScheduledEmail\" where recipient like 'd_@%'")"

echo "===== S15: invalid input through the API"
H=(-H "Cookie: $COOKIE" -H 'Origin: http://localhost:5173' -H 'Content-Type: application/json')
p() { curl -s -w ' HTTP=%{http_code}' -X POST localhost:4100/api/emails/schedule "${H[@]}" -H "Idempotency-Key: rel-key-$1" -d "$2" | grep -o 'HTTP=[0-9]*\|"code":"[A-Z_]*"\|"path":"[^"]*","message":"[^"]*"' | head -3 | tr '\n' ' '; echo; }
echo -n "invalid email:      "; p bad1 "{\"senderAccountId\":\"$SID\",\"subject\":\"s\",\"body\":\"b\",\"recipients\":[\"ok@example.com\",\"not-an-email\"],\"startAt\":\"$(iso 60)\",\"delayBetweenEmailsSeconds\":2,\"hourlyLimit\":10}"
echo -n "no recipients:      "; p bad2 "{\"senderAccountId\":\"$SID\",\"subject\":\"s\",\"body\":\"b\",\"recipients\":[],\"startAt\":\"$(iso 60)\",\"delayBetweenEmailsSeconds\":2,\"hourlyLimit\":10}"
echo -n "malformed JSON:     "; p bad3 '{"recipients": ["a@b.c",'
echo -n "negative delay:     "; p bad4 "{\"senderAccountId\":\"$SID\",\"subject\":\"s\",\"body\":\"b\",\"recipients\":[\"a@example.com\"],\"startAt\":\"$(iso 60)\",\"delayBetweenEmailsSeconds\":-1,\"hourlyLimit\":10}"
echo -n "bad date:           "; p bad5 "{\"senderAccountId\":\"$SID\",\"subject\":\"s\",\"body\":\"b\",\"recipients\":[\"a@example.com\"],\"startAt\":\"tomorrow\",\"delayBetweenEmailsSeconds\":1,\"hourlyLimit\":10}"
echo -n "no session:         "; curl -s -o /dev/null -w 'HTTP=%{http_code}\n' localhost:4100/api/emails/scheduled
echo -n "bull board no auth: "; curl -s -o /dev/null -w 'HTTP=%{http_code} -> %{redirect_url}\n' -H 'Accept: text/html' localhost:4100/admin/queues
echo -n "bull board authed:  "; curl -s -o /dev/null -w 'HTTP=%{http_code}\n' -H "Cookie: $COOKIE" localhost:4100/admin/queues
log "rows created by invalid requests: $($PSQL -c "select count(*) from \"ScheduledEmail\" where recipient in ('ok@example.com','a@example.com','not-an-email')")"

echo "===== S1 result (waiting for the 2-minute email)"
for _ in $(seq 1 150); do [ "$($PSQL -c "select status from \"ScheduledEmail\" where id='$ID'")" = SENT ] && break; sleep 1; done
$PSQL -c "select 'single: '||status||' scheduled='||to_char(\"scheduledAt\",'HH24:MI:SS.MS')||' sent='||to_char(\"sentAt\",'HH24:MI:SS.MS')||' late='||round(extract(epoch from \"sentAt\"-\"scheduledAt\")::numeric,2)||'s created→scheduled='||round(extract(epoch from \"scheduledAt\"-\"createdAt\")::numeric,1)||'s' from \"ScheduledEmail\" where id='$ID'"

echo "===== errors"; errors_in_logs 20
term api; term worker; log "clean shutdowns: $(plain $S/api.log $S/worker.log | grep -c 'shutdown complete')"
pkill -9 -f "fake-slack-server[.]ts"; stop_all
