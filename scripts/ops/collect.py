"""Produce only the fixed, non-personal WQT operations snapshot fields."""
from datetime import datetime, timezone
import grp
import json
import math
import os
from pathlib import Path
import ssl
import subprocess
import sys
import time

ROOT = Path('/var/lib/wqt-dashboard')
CONFIG = Path('/etc/wqt-dashboard')
BRAND = 'https://www.ai5000days.com/'
ADMIN = 'https://admin.ai5000days.com/'
SCORING = 'https://scoring.ai5000days.com/'
TARGETS = {
    'brand': [BRAND],
    'admin': [ADMIN + 'admin/', ADMIN + 'api/health'],
    'scoring': [SCORING + path for path in ('player/', 'player/player.js', 'api/health', 'api/cards')],
}
VIDEO = BRAND + 'assets/video/immunity-plan-bg.mp4'
WEEK = 7 * 86400


def run(*args):
    return subprocess.check_output(args, timeout=25, text=True, stderr=subprocess.DEVNULL).strip()


def timestamp(value):
    parsed = datetime.fromisoformat(value.replace('Z', '+00:00'))
    if not parsed.tzinfo:
        raise ValueError('timestamp must include timezone')
    return int(parsed.timestamp())


def number(x, maximum):
    return type(x) in (int, float) and 0 <= x <= maximum and math.isfinite(x)


def parse(rows, now):
    slots = {}
    for row in rows:
        try:
            event = json.loads(row)
            at = timestamp(event['time'])
            if at > now or at < now - WEEK or event.get('attempt') not in (1, 2):
                continue
            items = {x['url']: x for x in event['results']}
            sample = {'time': at}
            for name, urls in TARGETS.items():
                group = urls + ([VIDEO] if name == 'brand' and VIDEO in items else [])
                if not all(u in items and number(items[u].get('ms'), 300000) for u in group):
                    continue
                sample[name] = dict(ok=all(items[u]['result'] == 'OK' for u in group),
                                    ms=round(max(items[u]['ms'] for u in group)))
            if len(sample) > 1 and slots.get(at // 300, {}).get('time', 0) <= at:
                slots[at // 300] = sample
        except (ValueError, TypeError, KeyError, AttributeError, OverflowError):
            continue
    return [slots[k] for k in sorted(slots)]


def cpu():
    def ticks():
        fields = list(map(int, Path('/proc/stat').read_text().splitlines()[0].split()[1:9]))
        return sum(fields), fields[3] + fields[4]
    a, idle = ticks()
    time.sleep(1)
    b, idle2 = ticks()
    return round(max(0, min(100, 100 * (1 - (idle2 - idle) / (b - a)))), 1) if b > a else None


def machine(role):
    watch = json.loads(Path('/var/lib/wqt-watch/latest.json').read_text())
    if watch['role'] != role:
        raise ValueError('wrong host role')
    expiry = run('systemctl', 'show', 'wqt-watch.service', '-p', 'ExecStart', '--value')
    expiry = expiry.split('watch.py ' + role + ' ', 1)[1].split()[0].rstrip(';')
    mem = {k: int(v.split()[0]) for k, v in
           (line.split(':', 1) for line in Path('/proc/meminfo').read_text().splitlines())}
    disk = os.statvfs('/srv/wqt-next')
    return dict(id=role, time=watch['time'], cpuPct=cpu(),
                memoryPct=round(100 * (1 - mem['MemAvailable'] / mem['MemTotal']), 1),
                memoryFreeMb=mem['MemAvailable'] // 1024,
                diskPct=round(100 * (1 - disk.f_bavail / disk.f_blocks), 1),
                diskFreeMb=disk.f_bavail * disk.f_frsize // 1048576,
                expiresAt=timestamp(expiry), healthy=watch['issues'] == [])


def clean_probe(raw, now):
    """Rebuild the structure on the receiving host. Never copy arbitrary strings."""
    obj = json.loads(raw)
    remote = obj['server']
    if remote['id'] != 'probe' or not number(remote['time'], now + 30):
        raise ValueError('unexpected peer')
    safe = {'id': 'probe', 'time': int(remote['time'])}
    for name, limit in [('cpuPct', 100), ('memoryPct', 100), ('diskPct', 100),
                        ('diskFreeMb', 10**9), ('memoryFreeMb', 10**9), ('expiresAt', 10**10)]:
        if number(remote.get(name), limit):
            safe[name] = remote[name]
    if type(remote.get('healthy')) is bool:
        safe['healthy'] = remote['healthy']
    samples = []
    for row in obj['samples'][-2017:]:
        if type(row.get('time')) is not int or not now-WEEK <= row['time'] <= now:
            continue
        item = {'time': row['time']}
        for name in TARGETS:
            point = row.get(name, {})
            if type(point.get('ok')) is bool and number(point.get('ms'), 300000):
                item[name] = dict(ok=point['ok'], ms=point['ms'])
        samples.append(item)
    return safe, samples


def save(name, data, group):
    tmp = ROOT / (name + '.tmp')
    tmp.write_text(json.dumps(data, separators=(',', ':')))
    os.chown(tmp, 0, grp.getgrnam(group).gr_gid)
    tmp.chmod(0o640)
    tmp.replace(ROOT / name)


def pull():
    return run('ssh', '-F', '/dev/null', '-i', str(CONFIG / 'reader'),
               '-o', 'UserKnownHostsFile=' + str(CONFIG / 'known_hosts'),
               '-o', 'StrictHostKeyChecking=yes', '-o', 'BatchMode=yes',
               '-o', 'IdentitiesOnly=yes', '-o', 'ConnectTimeout=8',
               'wqtmetrics@' + (CONFIG / 'host').read_text().strip(), 'read')


def collect(role):
    if role == 'probe':
        rows = run('journalctl', '--since', '7 days ago', '-u', 'wqt-uptime.service',
                   '-o', 'cat', '--no-pager', '-n', '30000').splitlines()
        samples = parse(rows, int(time.time()))
        save('probe.json', dict(server=machine(role), samples=samples), 'wqtmetrics')
        print('probe periods', len(samples))
        return 0

    out = dict(servers=[machine('origin')], samples=[], backup=None, certificateExpiresAt=None)
    problems = []
    try:
        raw = pull()
        if len(raw) > 1048576:
            raise ValueError('oversize peer snapshot')
        server, out['samples'] = clean_probe(raw, int(time.time()))
        out['servers'].append(server)
    except Exception:
        problems.append('probe')
        # Retain only the previous remote fields, including their original timestamps.
        if (ROOT / 'summary.json').exists():
            previous = json.loads((ROOT / 'summary.json').read_text())
            out['samples'] = previous['samples']
            out['servers'] += [s for s in previous['servers'] if s['id'] == 'probe']
    try:
        record = json.loads(Path('/srv/wqt-next/backups/last-success.json').read_text())
        out['backup'] = dict(at=int(datetime.strptime(record['successAt'], '%Y%m%dT%H%M%SZ')
                                     .replace(tzinfo=timezone.utc).timestamp()), bytes=int(record['bytes']))
    except Exception:
        problems.append('backup')
    try:
        end = run('openssl', 'x509', '-in', '/etc/letsencrypt/live/wqt-live/fullchain.pem',
                  '-noout', '-enddate').split('=', 1)[1]
        out['certificateExpiresAt'] = int(ssl.cert_time_to_seconds(end))
    except Exception:
        problems.append('certificate')
    out['generatedAt'] = int(time.time())
    save('summary.json', out, 'wqtapp')
    print('origin periods', len(out['samples']), 'missing', problems)
    return int(bool(problems))


if __name__ == '__main__':
    os.umask(0o077)
    if sys.argv[1:] not in (['origin'], ['probe']):
        sys.exit('role must be origin or probe')
    sys.exit(collect(sys.argv[1]))
