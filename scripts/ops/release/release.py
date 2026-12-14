#!/usr/bin/env python3
"""Root-operated release switch. Never invoked from HTTP or CI."""
import argparse
import calendar
from contextlib import contextmanager
import fcntl
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import socket
import ssl
import stat
import subprocess
import sys
import tempfile
import time
import zipfile

BASE = Path('/srv/wqt-next')
BRAND = Path('/srv/ai5000-brand')
STATE = Path('/var/lib/wqt-release')
NGINX = Path('/etc/nginx/conf.d/wqt-public.conf')
DROPIN = Path('/etc/systemd/system/wqt-app.service.d/90-release.conf')
SHA = re.compile('[0-9a-f]{40}')
DIGEST = re.compile('[0-9a-f]{64}')
LIMIT = 1024 * 1024 * 1024
APP_FILES = ('server.js', 'package.json', 'package-lock.json')
APP_DIRS = ('public/', 'src/', 'shared/', 'admin-web/dist/', 'enterprise-panel/dist/')


def require(value, message):
    if not value:
        raise ValueError(message)


def atomic(path, data, mode=0o600):
    path.parent.mkdir(exist_ok=True, parents=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        os.fchmod(f.fileno(), mode)
        f.write(data.encode())
        f.flush()
        os.fsync(f.fileno())
    os.replace(f.name, path)
    fd = os.open(path.parent, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def sha(path):
    result = hashlib.sha256()
    with path.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            result.update(chunk)
    return result.hexdigest()


def unpack(archive, root, target, revision):
    seen = set()
    total = 0
    with zipfile.ZipFile(archive) as z:
        require(len(z.infolist()) <= 20000, 'too many entries')
        for info in z.infolist():
            name = info.filename
            parts = name.split('/')
            mode = stat.S_IFMT(info.external_attr >> 16)
            require(mode in (0, stat.S_IFREG) and not info.is_dir() and not info.flag_bits & 1,
                    'regular unencrypted files required')
            require(name not in seen and '\\' not in name and ':' not in name
                    and not any(not p or p.startswith('.') or p == 'node_modules' for p in parts)
                    and not any(ord(c) < 32 for c in name), 'invalid or duplicate path')
            seen.add(name)
            total += info.file_size
            require(total <= LIMIT and not name.lower().endswith(('.key', '.p12', '.pem', '.env', '.dump')),
                    'size or sensitive file rejected')
            if name != 'release.json':
                if target == 'brand':
                    require(name.startswith('assets/') or (len(parts) == 1 and
                            name.endswith(('.html', '.txt', '.xml', '.json'))), 'unexpected public file')
                else:
                    require(name in APP_FILES or name.startswith(APP_DIRS), 'unexpected application file')
            dest = root / name
            dest.parent.mkdir(parents=True, exist_ok=True)
            with z.open(info) as src, dest.open('xb') as out:
                shutil.copyfileobj(src, out, 256 * 1024)
            dest.chmod(0o644)
    metadata = root / 'release.json'
    require(metadata.stat().st_size < 4096 and json.loads(metadata.read_text()) ==
            {'target': target, 'revision': revision}, 'version/target mismatch')
    metadata.unlink()
    if target == 'brand':
        page = (root / 'index.html').read_text()
        require('给孩子数智免疫力' in page and 'immunity-plan-bg.mp4' in page, 'unexpected homepage')
        for html in root.rglob('*.html'):
            require(not re.search(r'<(?:form|input|textarea)\b', html.read_text(), re.I), 'forms disabled')
        require((root / 'assets/video/immunity-plan-bg.mp4').stat().st_size > 32, 'missing film')
    else:
        for required in (*APP_FILES, 'src/app.js', 'admin-web/dist/index.html', 'enterprise-panel/dist/index.html',
                         'public/player/index.html', 'public/player/player.js'):
            require((root / required).stat().st_size > 0, 'incomplete application')
        media = root / 'public/player/media'
        video = 'guardian-tutorial-v4-1080p.mp4'
        manifest = json.loads((media / 'tutorial-manifest.json').read_text())
        require(manifest['file'] == video and sha(media / video) == manifest['sha256'], 'tutorial mismatch')
    return total


def compatible(root, baseline):
    # This lane cannot reverse schema, bootstrap or dependency changes.
    for file in ('package.json', 'package-lock.json'):
        require(json.loads((root / file).read_text()) == json.loads((baseline / file).read_text()),
                'dependency or package change needs separate review')
    def protected(path):
        paths = [path / n for n in ('server.js', 'src/runtime.js', 'src/db.js', 'src/cards-db.js')]
        paths.extend((path / 'src/db').rglob('*'))
        return {str(p.relative_to(path)): sha(p) for p in paths if p.is_file()}
    require(protected(root) == protected(baseline), 'schema or startup change needs separate release')


def execute(*args, timeout=45):
    return subprocess.run(args, capture_output=True, text=True, timeout=timeout, check=True).stdout.strip()


def read_url(host, path, limit=2**20, headers=None):
    # Validate the actual local TLS listener with the public SNI and CA chain.
    conn = http.client.HTTPSConnection(host, timeout=6, context=ssl.create_default_context())
    conn._create_connection = lambda *_a, **_kw: socket.create_connection(('127.0.0.1', 443), 6)
    try:
        conn.request('GET', path, headers=headers or {})
        response = conn.getresponse()
        body = response.read(limit + 1)
        require(len(body) <= limit, 'oversize smoke response')
        return response.status, body
    finally:
        conn.close()


def smoke(target, record, root, request=read_url):
    def equal_file(host, url, file):
        code, data = request(host, url, 8 * 1024**2)
        require(code == 200 and data == (root / file).read_bytes(), 'entry content mismatch')
    if target == 'brand':
        host = 'www.ai5000days.com'
        equal_file(host, '/', 'index.html')
        film = 'assets/video/immunity-plan-bg.mp4'
        code, data = request(host, '/' + film, 32, {'Range': 'bytes=0-31'})
        with (root / film).open('rb') as f:
            require(code == 206 and data[4:8] == b'ftyp' and data == f.read(32), 'video range failed')
        require(request(host, '/api/config')[0] == 404, 'form endpoint exposed')
        return
    scoring, admin = 'scoring.ai5000days.com', 'admin.ai5000days.com'
    for host in (scoring, admin):
        status, data = request(host, '/api/health')
        require(status == 200 and json.loads(data) == {'ok': True, 'release': record['revision']},
                'health version mismatch')
        require(request(host, '/api/downloads')[0] == 401, 'anonymous download guard failed')
    equal_file(scoring, '/player/', 'public/player/index.html')
    equal_file(scoring, '/player/player.js', 'public/player/player.js')
    equal_file(admin, '/admin/', 'admin-web/dist/index.html')
    status, data = request(scoring, '/api/cards')
    require(status == 200 and len(json.loads(data)['cards']) > 0, 'card check failed')
    status, data = request(scoring, '/api/auth/verification-options')
    require(status == 200 and json.loads(data).get('captchaEnabled') is True, 'captcha disabled')
    if (root / 'src/platform/operations/dashboard.js').exists():
        require(request(admin, '/api/admin/operations')[0] == 401, 'dashboard guard failed')


def release_root(target, record):
    if record.get('initial'):
        return BASE / 'app' if target == 'app' else BRAND / record['revision'][:7]
    require(DIGEST.fullmatch(record['sha256']), 'invalid release identifier')
    return (BASE if target == 'app' else BRAND) / 'releases' / record['sha256']


class Production:
    def verify(self, target, record):
        root = release_root(target, record)
        if target == 'app':
            require(execute('systemctl', 'show', 'wqt-app', '-p', 'WorkingDirectory', '--value') == str(root),
                    'unexpected service directory')
        else:
            require(NGINX.read_text().count('root ' + str(root) + ';') == 1, 'unexpected homepage root')
        for attempt in range(6):
            try:
                smoke(target, record, release_root(target, record))
                return
            except Exception:
                if attempt == 5:
                    raise
                time.sleep(2)

    def prepare(self, target, record, root):
        if target == 'app':
            compatible(root, BASE / 'app')
            execute(str(BASE / 'node/bin/node'), '--check', str(root / 'server.js'))
            (root / 'node_modules').symlink_to(BASE / 'app/node_modules', target_is_directory=True)
            shutil.chown(root, group='wqtapp')
            root.chmod(0o750)
            # The last EnvironmentFile overrides only the two version markers.
            atomic(root / 'version.env', ''.join(k + '=' + record['revision'] + '\n'
                   for k in ('WQT_RELEASE_SHA', 'SOURCE_GIT_COMMIT_SHA')))
        else:
            root.chmod(0o755)
        for entry in root.rglob('*'):
            if not entry.is_symlink() and entry.is_dir():
                entry.chmod(0o755)

    def before(self, target):
        if target == 'app':
            start = int(time.time())
            execute('systemctl', 'start', 'wqt-backup.service', timeout=360)
            success = json.loads((BASE / 'backups/last-success.json').read_text())
            stamp = calendar.timegm(time.strptime(success['successAt'], '%Y%m%dT%H%M%SZ'))
            require(start-60 <= stamp <= time.time()+60 and success['bytes'] > 1000 and
                    DIGEST.fullmatch(success['sha256']), 'backup missing or stale')

    def switch(self, target, record, previous):
        root = release_root(target, record)
        if target == 'brand':
            conf = NGINX.read_text()
            current = 'root ' + str(release_root(target, previous)) + ';'
            desired = 'root ' + str(root) + ';'
            require(conf.count(current) + conf.count(desired) == 1, 'unexpected nginx root')
            atomic(NGINX, conf.replace(current, desired), 0o644)
            execute('nginx', '-t')
            execute('systemctl', 'reload', 'nginx')
        else:
            if DROPIN.exists():
                require(DROPIN.read_text().startswith('# WQT release\n'), 'unmanaged override')
            if record.get('initial'):
                DROPIN.unlink(missing_ok=True)
            else:
                atomic(DROPIN, f'# WQT release\n[Service]\nWorkingDirectory={root}\n'
                       f'EnvironmentFile={root}/version.env\n', 0o644)
            execute('systemctl', 'daemon-reload')
            execute('systemctl', 'reset-failed', 'wqt-app')
            execute('systemctl', 'restart', 'wqt-app', timeout=90)

def tree_hash(root, target):
    h = hashlib.sha256()
    paths = []
    for directory, folders, files in os.walk(root):
        if target == 'app' and 'node_modules' in folders:
            modules = Path(directory) / 'node_modules'
            if modules.is_symlink():
                require(modules.readlink() == BASE / 'app/node_modules', 'unexpected dependency link')
            folders.remove('node_modules')
        paths.extend(Path(directory) / name for name in folders + files)
    for p in sorted(paths):
        rel = p.relative_to(root).as_posix()
        require(not p.is_symlink(), 'unexpected symlink in release')
        if p.is_file():
            h.update(rel.encode() + b'\0' + sha(p).encode())
    return h.hexdigest()


@contextmanager
def locked():
    STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (STATE / 'switch.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


class Release:
    def __init__(self, target, host):
        require(target in ('app', 'brand'), 'unknown target')
        self.target = target
        self.host = host
        self.path = STATE / (target + '.json')
        self.state = json.loads(self.path.read_text()) if self.path.exists() else {}

    def save(self):
        atomic(self.path, json.dumps(self.state, indent=2))

    def log(self, event, record):
        with (STATE / 'audit.jsonl').open('a') as f:
            f.write(json.dumps(dict(at=int(time.time()), event=event, target=self.target,
                                    revision=record['revision'], sha256=record['sha256'])) + '\n')
            f.flush()
            os.fsync(f.fileno())

    def initialize(self, rev):
        require(not self.state and SHA.fullmatch(rev), 'already initialized or invalid SHA')
        item = {'revision': rev, 'initial': True}
        root = release_root(self.target, item)
        require(root.is_dir(), 'baseline missing')
        self.host.verify(self.target, item)
        item['sha256'] = tree_hash(root, self.target)
        self.state['active'] = item
        self.save()
        self.log('baseline', item)

    def confirm(self, expected):
        require(self.state.get('active') and not self.state.get('pending'), 'init or recover first')
        active = self.state['active']
        require(expected == active['sha256'], 'active release changed; review again')
        self.integrity(active)
        self.host.verify(self.target, active)

    def integrity(self, record):
        root = release_root(self.target, record)
        require(root.is_dir() and tree_hash(root, self.target) == record.get('tree', record['sha256']),
                'release changed on disk')

    def stage(self, source, revision, digest):
        require(SHA.fullmatch(revision) and DIGEST.fullmatch(digest), 'full revision and SHA256 required')
        require(source.is_file() and not source.is_symlink() and source.stat().st_size <= LIMIT,
                'invalid archive')
        record = dict(revision=revision, sha256=digest)
        dest = release_root(self.target, record)
        dest.parent.mkdir(exist_ok=True, mode=0o755)
        dest.parent.chmod(0o755)
        require(shutil.disk_usage(dest.parent).free > 3 * LIMIT, 'insufficient staging space')
        with tempfile.TemporaryDirectory(dir=dest.parent) as tmp:
            archive = Path(tmp) / 'input.zip'
            shutil.copyfile(source, archive)
            require(sha(archive) == digest, 'archive checksum mismatch')
            root = Path(tmp) / 'content'
            root.mkdir()
            unpack(archive, root, self.target, revision)
            self.host.prepare(self.target, record, root)
            record['tree'] = tree_hash(root, self.target)
            if dest.exists():
                self.integrity(record)
            else:
                root.rename(dest)
        self.log('staged', record)
        return record

    def recover(self):
        prior, candidate = self.state['active'], self.state['pending']
        try:
            self.integrity(prior)
            self.host.switch(self.target, prior, candidate)
            self.host.verify(self.target, prior)
        except Exception as exc:
            self.log('rollback_failed', prior)
            raise RuntimeError('ROLLBACK FAILED; keep journal and inspect host') from exc
        del self.state['pending']
        self.save()
        self.log('restored', prior)

    def activate(self, candidate):
        prior = self.state['active']
        require(candidate['sha256'] != prior['sha256'], 'already active')
        self.integrity(candidate)
        self.host.before(self.target)
        self.log('switching', candidate)
        self.state['pending'] = candidate
        self.save()
        try:
            self.host.switch(self.target, candidate, prior)
            self.host.verify(self.target, candidate)
            atomic(self.path, json.dumps(dict(active=candidate, previous=prior), indent=2))
        except (Exception, KeyboardInterrupt) as exc:
            self.recover()
            raise RuntimeError('candidate failed; previous release verified') from exc
        self.state = dict(active=candidate, previous=prior)
        self.log('verified', candidate)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['status', 'init', 'deploy', 'rollback', 'recover', 'check'])
    parser.add_argument('target', choices=['brand', 'app'])
    parser.add_argument('--revision', default='')
    parser.add_argument('--archive', type=Path)
    parser.add_argument('--sha256', default='')
    parser.add_argument('--expect', help='current active SHA256')
    parser.add_argument('--approve', help='explicitly approved destination SHA256')
    a = parser.parse_args()
    require(os.geteuid() == 0, 'use authorized host operator')
    with locked():
        r = Release(a.target, Production())
        if a.action == 'init':
            r.initialize(a.revision)
        elif a.action == 'recover':
            require(r.state.get('pending') and r.state['active']['sha256'] == a.approve,
                    'expected original digest for pending transaction')
            r.recover()
        elif a.action in ('deploy', 'rollback', 'check'):
            if a.action == 'rollback':
                candidate = r.state.get('previous')
                require(candidate and candidate['sha256'] == a.approve, 'confirm previous digest')
                # A manual rollback must work even if the active health check fails.
                require(not r.state.get('pending') and r.state['active']['sha256'] == a.expect,
                        'unexpected state')
            else:
                require(a.archive and a.sha256 and a.revision, 'candidate details required')
                if a.action == 'deploy':
                    require(a.approve == a.sha256, 'confirm exact candidate digest')
                r.confirm(a.expect)
                candidate = r.stage(a.archive, a.revision, a.sha256)
            if a.action == 'check':
                print(json.dumps({'checked': candidate}))
            else:
                r.activate(candidate)
        print(json.dumps(r.state))


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print('release error:', type(error).__name__, str(error) if isinstance(
            error, (ValueError, RuntimeError)) else 'inspect local service logs', file=sys.stderr)
        sys.exit(1)
