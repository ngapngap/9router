#!/bin/bash
# Sức khoẻ 9router sau khi thêm cơ chế lock ví + recheck: chỉ báo khi có bất thường.
# Chạy bởi cron mỗi 30 phút. Im lặng khi mọi thứ bình thường.
set -uo pipefail

CFG=/root/.openclaw/openclaw.json
CHAT_ID=474650823
LOG=/root/9router/.health-check.log
STATE=/root/9router/.health-check-since
C=9router

DB=/var/lib/docker/volumes/9router-data/_data/db/data.sqlite
now_iso() { date -u '+%Y-%m-%dT%H:%M:%SZ'; }

say() { echo "[$(date '+%d/%m %H:%M')] $*" >> "$LOG"; }
alert() {
  say "ALERT: $*"
  TOKEN=$(python3 -c "import json;print(json.load(open('$CFG'))['channels']['telegram']['botToken'])" 2>/dev/null)
  [ -n "${TOKEN:-}" ] && curl -s -m 10 "https://api.telegram.org/bot$TOKEN/sendMessage" \
    -d chat_id="$CHAT_ID" -d text="$*" >/dev/null
}

PROBLEMS=()

# 1. Container sống không
if ! docker ps --format '{{.Names}}' | grep -qx "$C"; then
  PROBLEMS+=("container $C không chạy")
fi

# 2. Scheduler còn sống (log khởi động có, và không có 'tick failed' lặp lại)
FAILS=$(docker logs "$C" --since 30m 2>&1 | grep -c 'POINTS_RECHECK] tick failed')
[ "$FAILS" -ge 3 ] && PROBLEMS+=("pointsRecheck tick failed ${FAILS} lần/30 phút")

# 3. Tỉ lệ lỗi 30 phút gần nhất
REQ=$(docker logs "$C" --since 30m 2>&1 | grep -c '📊 DONE')
ERR=$(docker logs "$C" --since 30m 2>&1 | grep -c '✗ ERROR')
if [ "$REQ" -ge 20 ]; then
  PCT=$(( ERR * 100 / (REQ + ERR) ))
  [ "$PCT" -ge 10 ] && PROBLEMS+=("tỉ lệ lỗi ${PCT}% (${ERR}/${REQ}+${ERR}) trong 30 phút")
fi

# 4. Quá nửa pool bị lock (dấu hiệu rule lock bắt nhầm)
LOCKED=$(python3 - "$DB" <<'PY'
import sqlite3,json,sys,datetime
db=sys.argv[1]; now=datetime.datetime.now(datetime.timezone.utc)
c=sqlite3.connect('file:'+db+'?mode=ro',uri=True)
tot=0; locked=0; exh=0
for (d,) in c.execute("select data from providerConnections"):
    j=json.loads(d); tot+=1
    hit=False
    for k,v in j.items():
        if k.startswith('modelLock_') and v:
            try:
                if datetime.datetime.fromisoformat(v.replace('Z','+00:00'))>now: hit=True
            except Exception: pass
    if j.get('pointsExhaustedUntil'):
        try:
            if datetime.datetime.fromisoformat(j['pointsExhaustedUntil'].replace('Z','+00:00'))>now: exh+=1
        except Exception: pass
    if hit: locked+=1
print(f"{locked} {tot} {exh}")
PY
)
L=$(echo "$LOCKED" | cut -d' ' -f1); T=$(echo "$LOCKED" | cut -d' ' -f2); E=$(echo "$LOCKED" | cut -d' ' -f3)
if [ "${T:-0}" -gt 0 ] && [ "${L:-0}" -gt $((T / 2)) ]; then
  PROBLEMS+=("${L}/${T} connection đang bị lock")
fi

# 5. Account hết ví: chỉ báo khi tăng vọt (>=5) — bình thường 1-2 cái là chuyện của pool free
[ "${E:-0}" -ge 5 ] && PROBLEMS+=("${E} account đang cạn ví điểm")

if [ ${#PROBLEMS[@]} -eq 0 ]; then
  say "OK req30m=${REQ} err30m=${ERR} locked=${L:-0}/${T:-0} exhausted=${E:-0}"
  exit 0
fi

MSG="⚠️ 9router: $(IFS='; '; echo "${PROBLEMS[*]}") | req30m=${REQ} err30m=${ERR} locked=${L:-0}/${T:-0} exhausted=${E:-0}"
alert "$MSG"
exit 1
