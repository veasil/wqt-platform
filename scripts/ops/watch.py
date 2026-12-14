"""Read-only WQT checks. No request paths, personal records or credentials in logs."""
import base64
from datetime import datetime, timezone, timedelta
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time
import urllib.request

ROOT = Path('/srv/wqt-next')
STATE = Path('/var/lib/wqt-watch')
BOT = Path('/etc/wqt-watch/feishu.json')


def command(args, timeout=6, env=None):
    result = subprocess.run(args, cwd=ROOT, capture_output=True, text=True,
                            env=env, timeout=timeout, check=True)
    return result.stdout.strip()


def age_seconds(record, now):
    stamp = datetime.strptime(record['successAt'], '%Y%m%dT%H%M%SZ')
    if record['bytes'] < 1000 or not re.fullmatch('[a-f0-9]{64}', record['sha256']):
        raise ValueError('invalid backup summary')
    return int(now - stamp.replace(tzinfo=timezone.utc).timestamp())


def thresholds(m):
    problems = []
    if m['disk_free_pct'] < 15 or m['disk_free_mb'] < 2048:
        problems.append('磁盘空间不足')
    if m['memory_available_mb'] < 256:
        problems.append('可用内存低于 256 MiB')
    if m['host_days'] <= 7:
        problems.append('主机将在 7 天内到期，请核实续费')
    if 'backup_age_s' in m and not -60 <= m['backup_age_s'] <= 7200:
        problems.append('备份时间异常或超过两小时')
    if m.get('restarts', 0) > 0:
        problems.append('服务发生自动重启')
    if m.get('http_5xx', 0) >= 3 and m['http_5xx'] >= m['requests'] * 0.05:
        problems.append('最近五分钟服务器错误率过高')
    if m.get('slow', 0) >= 5 and m['slow'] >= m['requests'] * 0.2:
        problems.append('最近五分钟慢请求过多')
    return problems


def traffic(now, rows):
    count = errors = slow = 0
    for row in rows:
        ts, code, duration = row.split()
        if now - 300 <= float(ts) <= now + 1:
            count += 1
            errors += int(code) >= 500
            slow += float(duration) >= 3
    return dict(requests=count, http_5xx=errors, slow=slow)


def inspect(role, expiry, previous, now):
    problems, m, counters = [], {}, {}
    def check(label, fn):
        try:
            return fn()
        except Exception:
            problems.append(label)
            return None

    total, _, free = shutil.disk_usage(ROOT)
    m['disk_free_pct'] = round(free * 100 / total, 1)
    m['disk_free_mb'] = free // 1048576
    m['memory_available_mb'] = int(next(line.split()[1] for line in
        Path('/proc/meminfo').read_text().splitlines() if line.startswith('MemAvailable:'))) // 1024
    m['host_days'] = round((datetime.fromisoformat(expiry).timestamp() - now) / 86400, 2)
    if role == 'origin':
        services = ['nginx', 'wqt-app', 'wqt-pg', 'wqt-redis', 'wqt-cert-renew.timer',
                    'wqt-backup.timer']
        for name in services:
            check(name + ' 未运行', lambda: command(['systemctl', 'is-active', name]))
            if not name.endswith('.timer'):
                value = check(name + ' 重启计数不可读', lambda: int(command(
                    ['systemctl', 'show', '-p', 'NRestarts', '--value', name])))
                if value is not None:
                    counters[name] = value
        m['restarts'] = sum(max(0, v - previous.get(k, v)) for k, v in counters.items())
        age = check('备份记录不可用', lambda: age_seconds(json.loads(
            (ROOT / 'backups/last-success.json').read_text()), now))
        if age is not None:
            m['backup_age_s'] = age
        if check('备份任务不可查', lambda: command(['systemctl', 'show',
                 'wqt-backup', '-p', 'Result', '--value'])) != 'success':
            problems.append('上次备份任务失败')
        check('证书不可读或剩余不足 14 天', lambda: command(['openssl', 'x509',
              '-in', '/etc/letsencrypt/live/wqt-live/fullchain.pem', '-noout', '-checkend', '1209600']))
        check('PostgreSQL 查询失败', lambda: command(['runuser', '-u', 'wqtpg', '--',
              'pg18/bin/psql', '-XAt', '-h', str(ROOT / 'wqtpg'), '-p', '15432',
              '-d', 'wqt_next', '-c', 'SELECT 1']))
        def redis_ping():
            secret = (ROOT / 'secrets/redispass').read_text().strip()
            if command(['redis-cli', '-h', '127.0.0.1', '-p', '16379', 'PING'],
                       env=dict(os.environ, REDISCLI_AUTH=secret)) != 'PONG':
                raise ValueError('redis failed')
        check('Redis 无响应', redis_ping)
        def recent():
            rows = command(['tail', '-n', '20000', '/var/log/nginx/wqt-metrics.log'])
            return traffic(now, rows.splitlines())
        m.update(check('访问指标不可读', recent) or {})
    else:
        check('公网定时器未启用', lambda: command(['systemctl', 'is-active', 'wqt-uptime.timer']))
        def public():
            data = command(['systemctl', 'show', 'wqt-uptime.service',
                            '-p', 'Result', '-p', 'ExecMainExitTimestampMonotonic'])
            fields = dict(line.split('=', 1) for line in data.splitlines())
            m['probe_age_s'] = int(time.monotonic() - int(fields['ExecMainExitTimestampMonotonic']) / 1e6)
            if fields['Result'] != 'success' or not 0 <= m['probe_age_s'] <= 660:
                raise ValueError('failed or stale')
        check('公网检查失败或超过 11 分钟未完成', public)
    return sorted(problems + thresholds(m)), m, counters


def message(text, secret, stamp):
    payload = {'msg_type': 'text', 'content': {'text': text}}
    if secret:
        key = f'{stamp}\n{secret}'.encode()
        payload.update(timestamp=str(stamp),
                       sign=base64.b64encode(hmac.digest(key, b'', hashlib.sha256)).decode())
    return json.dumps(payload, ensure_ascii=False).encode()


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def notify(text):
    if BOT.stat().st_mode & 0o077:
        raise ValueError('restrict file permissions')
    cfg = json.loads(BOT.read_text())
    if not re.fullmatch(r'https://open\.feishu\.cn/open-apis/bot/v2/hook/[a-zA-Z0-9_-]+', cfg['url']):
        raise ValueError('invalid destination')
    body = message(text, cfg.get('secret'), int(time.time()))
    req = urllib.request.Request(cfg['url'], body, {'Content-Type': 'application/json'})
    with urllib.request.build_opener(NoRedirect()).open(req, timeout=8) as response:
        return json.load(response).get('code') == 0


def deliver(state, label, issues, now, send):
    before = state.get('announced', [])
    if issues == before or now < state.get('retry_after', 0):
        return
    cleared = sorted(set(before) - set(issues))
    parts = ['WQT ' + label, datetime.fromtimestamp(now, timezone(timedelta(hours=8))).strftime('%m-%d %H:%M')]
    if issues:
        parts.append('故障或预警：' + '、'.join(issues))
    if cleared:
        parts.append('已恢复：' + '、'.join(cleared))
    try:
        ok = send('\n'.join(parts))
    except Exception:
        ok = False
    if ok:
        state.update(announced=issues, attempts=0, retry_after=0)
    else:
        attempts = state.get('attempts', 0) + 1
        state.update(attempts=attempts, retry_after=now + min(1800, 60 * 2 ** min(attempts - 1, 5)))


def main(role, expiry):
    target = STATE / 'latest.json'
    state = json.loads(target.read_text()) if target.exists() else {}
    now = int(time.time())
    issues, metrics, counters = inspect(role, expiry, state.get('counters', {}), now)
    if BOT.exists():
        deliver(state, '香港生产' if role == 'origin' else '杭州外部检查', issues, now, notify)
    state.update(time=now, role=role, metrics=metrics, issues=issues, counters=counters,
                 notification='off' if not BOT.exists() else 'retry' if state.get('attempts') else 'ready')
    tmp = target.with_suffix('.tmp')
    tmp.write_text(json.dumps(state, ensure_ascii=False))
    tmp.replace(target)
    print(json.dumps(state, ensure_ascii=False), flush=True)
    return 1 if issues or state['notification'] == 'retry' else 0


if __name__ == '__main__':
    sys.exit(main(*sys.argv[1:]))
