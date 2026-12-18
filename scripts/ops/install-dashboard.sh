#!/bin/sh
set -eu
cd /srv/wqt-next
role=$(systemctl show wqt-watch -p ExecStart --value | sed -n 's/.*watch.py \(origin\|probe\) .*/\1/p')
case $role in origin) seconds=59;;probe) seconds=20;; *) exit 1;; esac
cat > /etc/systemd/system/wqt-dashboard.service <<EOF
[Unit]
Description=WQT sanitized dashboard snapshot
After=network-online.target
[Service]
Type=oneshot
ExecStart=/usr/bin/python3 -B /srv/wqt-next/collect.py $role
TimeoutStartSec=65
UMask=0077
NoNewPrivileges=yes
ProtectHome=yes
ProtectSystem=strict
ReadWritePaths=/var/lib/wqt-dashboard
PrivateTmp=yes
EOF
cat >/etc/systemd/system/wqt-dashboard.timer <<EOF
[Unit]
Description=Refresh operations snapshot
[Timer]
OnCalendar=*-*-* *:*:$seconds
AccuracySec=1s
Persistent=yes
[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload; systemctl enable --now wqt-dashboard.timer; systemctl start wqt-dashboard; systemctl show wqt-dashboard -p Result
date
