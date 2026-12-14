"""Linux rehearsal. No production files, databases, networking or service manager."""
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

OPS = Path(__file__).resolve().parents[2] / 'scripts/ops'
sys.path[:0] = [str(OPS), str(OPS / 'release')]
import collect
import release as r

OLD = 'a' * 40
NEW = 'b' * 40


class Sandbox(r.Production):
    fail = None
    backup_error = False

    def before(self, target):
        if self.backup_error:
            raise ValueError('no backup')

    def verify(self, target, record):
        root = r.release_root(target, record)
        if target == 'brand':
            assert f'root {root};' in r.NGINX.read_text()
        elif record.get('initial'):
            assert not r.DROPIN.exists()
        else:
            assert f'WorkingDirectory={root}\n' in r.DROPIN.read_text()
        if self.fail in ('both', record['revision']):
            raise ValueError('failed smoke')


def payload(target, rev):
    if target == 'brand':
        return {'index.html': '给孩子数智免疫力 immunity-plan-bg.mp4 ' + rev,
                'assets/video/immunity-plan-bg.mp4': '0000ftyp' + 'a' * 32}
    media = 'public/player/media/'
    film = 'guardian-tutorial-v4-1080p.mp4'
    return {'server.js': 'true', 'src/app.js': rev, 'package.json': '{}', 'package-lock.json': '{}',
            'admin-web/dist/index.html': rev, 'enterprise-panel/dist/index.html': rev,
            'public/player/index.html': rev, 'public/player/player.js': rev,
            media + film: 'movie', media + 'tutorial-manifest.json': json.dumps(
                dict(file=film, sha256=hashlib.sha256(b'movie').hexdigest()))}


class Rehearsal(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = p = Path(tmp.name)
        for mock in [patch.multiple(r, BASE=p/'appbase', BRAND=p/'brand', STATE=p/'state',
                                    DROPIN=p/'unit/override', NGINX=p/'nginx.conf'),
                     patch.object(r, 'execute'), patch.object(r.shutil, 'chown')]:
            mock.start()
            self.addCleanup(mock.stop)
        r.STATE.mkdir()
        self.host = Sandbox()

    def fixture(self, target, extra=None):
        manager = r.Release(target, self.host)
        baseline = r.release_root(target, dict(initial=True, revision=OLD))
        for path, data in payload(target, OLD).items():
            file = baseline / path
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text(data)
        if target == 'app':
            (baseline / 'node_modules').mkdir()
        else:
            r.NGINX.write_text(f'root {baseline};')
        manager.initialize(OLD)
        archive = self.root / (target + '.zip')
        with zipfile.ZipFile(archive, 'w') as z:
            z.writestr('release.json', json.dumps(dict(target=target, revision=NEW)))
            for name, data in {**payload(target, NEW), **(extra or {})}.items():
                z.writestr(name, data)
        return manager, archive

    def cycle(self, target):
        m, archive = self.fixture(target)
        prior = m.state['active']
        m.confirm(prior['sha256'])
        with self.assertRaises(ValueError):
            m.confirm('0'*64)
        for version, digest in [(OLD, r.sha(archive)), (NEW, '0'*64)]:
            with self.assertRaises(ValueError):
                m.stage(archive, version, digest)
        candidate = m.stage(archive, NEW, r.sha(archive))
        self.assertEqual(m.stage(archive, NEW, r.sha(archive)), candidate)
        self.host.backup_error = True
        with self.assertRaisesRegex(ValueError, 'backup'):
            m.activate(candidate)
        self.assertNotIn('pending', m.state)
        self.host.backup_error = False
        self.host.fail = NEW
        with self.assertRaisesRegex(RuntimeError, 'previous release verified'):
            m.activate(candidate)
        self.assertEqual(m.state, {'active': prior})
        self.host.fail = None
        m.activate(candidate)
        self.assertEqual(m.state['previous'], prior)
        m.activate(m.state['previous'])
        self.assertEqual(m.state['active'], prior)
        self.host.fail = 'both'
        with self.assertRaisesRegex(RuntimeError, 'ROLLBACK FAILED'):
            m.activate(candidate)
        restarted = r.Release(target, self.host)
        self.assertEqual(restarted.state['pending'], candidate)
        with self.assertRaisesRegex(ValueError, 'recover'):
            restarted.confirm(prior['sha256'])
        self.host.fail = None
        restarted.recover()
        self.assertNotIn('pending', restarted.state)
        (r.release_root(target, candidate) / 'tampered').write_text('change')
        with self.assertRaisesRegex(ValueError, 'changed on disk'):
            restarted.activate(candidate)

    def test_brand(self):
        self.cycle('brand')

    def test_app(self):
        self.cycle('app')

    def test_schema_change(self):
        m, a = self.fixture('app', {'src/db/migrate.js': 'changed'})
        with self.assertRaisesRegex(ValueError, 'schema'):
            m.stage(a, NEW, r.sha(a))

    def test_bad_path_and_lock(self):
        m, a = self.fixture('brand', {'assets/../x': 'bad'})
        with self.assertRaisesRegex(ValueError, 'path'):
            m.stage(a, NEW, r.sha(a))
        with r.locked(), self.assertRaises(BlockingIOError), r.locked():
            self.fail('concurrent lock allowed')

    def test_cli_approval_and_revert(self):
        m, a = self.fixture('brand')
        old = m.state['active']['sha256']
        new = r.sha(a)

        def invoke(*args):
            with patch.object(r.os, 'geteuid', return_value=0), patch.object(r, 'Production', return_value=self.host), \
                    patch.object(sys, 'argv', ['release.py', *args]), patch('builtins.print'):
                r.main()
            return r.Release('brand', self.host).state['active']['sha256']

        deploy = ['deploy', 'brand', '--revision', NEW, '--archive', str(a), '--sha256', new, '--expect', old]
        for approval in [[], ['--approve', old]]:
            with self.assertRaisesRegex(ValueError, 'confirm'):
                invoke(*deploy, *approval)
        self.assertEqual(invoke('check', *deploy[1:]), old)
        self.assertEqual(invoke(*deploy, '--approve', new), new)
        with self.assertRaisesRegex(ValueError, 'changed'):
            invoke(*deploy, '--approve', new)
        self.assertEqual(invoke('rollback', 'brand', '--expect', new, '--approve', old), old)

    def test_real_loopback_http(self):
        # A separate listener follows the temporary config. Return HTTP 200 with
        # incorrect content after switching, then require the original response.
        import http.client
        from http.server import BaseHTTPRequestHandler, HTTPServer
        from threading import Thread

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                root = Path(r.NGINX.read_text()[5:-1])
                if self.path == '/':
                    data = (root / 'index.html').read_bytes()
                    self.send_response(200)
                    if NEW.encode() in data:
                        data = b'wrong page'
                elif self.path == '/assets/video/immunity-plan-bg.mp4' and self.headers.get('Range') == 'bytes=0-31':
                    self.send_response(206)
                    data = (root / self.path[1:]).read_bytes()[:32]
                else:
                    self.send_response(404)
                    data = b''
                self.end_headers()
                self.wfile.write(data)

        server = HTTPServer(('127.0.0.1', 0), Handler)
        self.addCleanup(server.server_close)
        Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)

        def request(host, path, limit=1024, headers=None):
            conn = http.client.HTTPConnection(*server.server_address, timeout=3)
            try:
                conn.request('GET', path, headers=headers or {})
                response = conn.getresponse()
                return response.status, response.read(limit)
            finally:
                conn.close()

        self.host.verify = lambda t, item: r.smoke(t, item, r.release_root(t, item), request)
        m, a = self.fixture('brand')
        with self.assertRaisesRegex(RuntimeError, 'previous release verified'):
            m.activate(m.stage(a, NEW, r.sha(a)))
        self.assertIn(OLD.encode(), request('', '/')[1])

    def test_probe(self):
        now = collect.timestamp('2026-12-14T09:02:00Z')
        def event(stamp, attempt):
            return json.dumps(dict(time=stamp, attempt=attempt, results=[
                dict(url=collect.BRAND, ms=attempt*10, result='OK' if attempt == 2 else 'FAIL')]))
        samples = collect.parse(['bad', event('2026-12-14T09:00:30Z', 2),
                                 event('2026-12-14T09:00:01Z', 1),
                                 event('2026-12-01T09:00:01Z', 1),
                                 event('2026-12-14T10:00:01Z', 1)], now)
        self.assertEqual(samples, [{'time':now-90, 'brand':dict(ok=True, ms=20)}])
        samples[0]['brand']['extra'] = 'omit'
        body = dict(server=dict(id='probe', time=now, cpuPct=101, extra='omit'), samples=samples)
        self.assertEqual(collect.clean_probe(json.dumps(body), now),
                         ({'id':'probe','time':now}, [{'time':now-90,'brand':dict(ok=True,ms=20)}]))
        body['server']['id'] = 'origin'
        with self.assertRaises(ValueError):
            collect.clean_probe(json.dumps(body), now)


if __name__ == '__main__':
    unittest.main(verbosity=2)
