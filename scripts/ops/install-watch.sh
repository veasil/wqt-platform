#!/bin/bash
set -euo pipefail
role=$1
expiry=$2
[[ $role == origin || $role == probe ]]
[[ $expiry =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[+]00:00$ ]]
cd /srv/wqt-next
install -d -m 700 /etc/wqt-watch
test -s watch.py
if [[ $role == origin ]]; then
 conf=/etc/nginx/conf.d/wqt-public.conf
 if ! grep -q 'wqt-metrics.log' "$conf"; then
  cp -p "$conf" before-metrics.nginx
  python3 - "$conf" <<'PY'
from pathlib import Path
import sys
p=Path(sys.argv[1])
s=p.read_text()
assert s.count('listen 443 ssl;')==2
s="log_format wqt_metrics '$msec $status $request_time';\n"+s.replace('listen 443 ssl;', 'listen 443 ssl;\n access_log /var/log/nginx/wqt-metrics.log wqt_metrics;')
p.write_text(s)
PY
  if ! nginx -t || ! systemctl reload nginx; then cp -p before-metrics.nginx "$conf";exit 1;fi
 fi
else
 systemctl start wqt-uptime
fi
cat >/etc/systemd/system/wqt-watch.service <<UNIT
[Unit]
Description=WQT production checks ($role)
After=network-online.target
[Service]
Type=oneshot
ExecStart=/usr/bin/python3 -B /srv/wqt-next/watch.py $role $expiry
WorkingDirectory=/srv/wqt-next
StateDirectory=wqt-watch
StateDirectoryMode=0700
UMask=0077
TimeoutStartSec=100
PrivateTmp=yes
ProtectHome=yes
ProtectSystem=strict
NoNewPrivileges=yes
UNIT
cat >/etc/systemd/system/wqt-watch.timer <<'UNIT'
[Unit]
Description=WQT incident check every two minutes
[Timer]
OnCalendar=*-*-* *:00/2:30
AccuracySec=5s
Persistent=true
[Install]
WantedBy=timers.target
UNIT
systemctl daemon-reload
systemctl enable --now wqt-watch.timer
systemctl start wqt-watch || { journalctl -u wqt-watch -n 6 -o cat;exit 1; }
cat /var/lib/wqt-watch/latest.json
