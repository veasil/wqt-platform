import base64
import hashlib
import hmac
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts' / 'ops'))
import watch


class WatchTest(unittest.TestCase):
    def test_limits(self):
        metrics = dict(memory_available_mb=1024, disk_free_pct=40, disk_free_mb=4000, host_days=8,
                       backup_age_s=7200, restarts=0)
        self.assertFalse(watch.thresholds(metrics))
        for key, value in [('backup_age_s', 7201), ('backup_age_s', -61), ('host_days', 7),
                           ('disk_free_pct', 14), ('disk_free_mb', 1200),
                           ('memory_available_mb', 200), ('restarts', 1)]:
            self.assertTrue(watch.thresholds({**metrics, key: value}))

    def test_backup(self):
        data = dict(successAt='19700101T000000Z', bytes=1001, sha256='a'*64)
        self.assertEqual(watch.age_seconds(data, 317), 317)
        with self.assertRaises(ValueError):
            watch.age_seconds({**data, 'sha256': ''}, 317)

    def test_traffic(self):
        m = watch.traffic(400, ['99 500 4', '100 500 1', '390 200 3', '399 502 2'])
        self.assertEqual(m, dict(requests=3, http_5xx=2, slow=1))
        self.assertEqual(watch.traffic(400, [])['requests'], 0)
        m.update(disk_free_pct=30, disk_free_mb=3000, memory_available_mb=1024, host_days=15)
        self.assertFalse(watch.thresholds(m))
        m.update(requests=10, http_5xx=3, slow=5)
        self.assertEqual(len(watch.thresholds(m)), 2)

    def test_sign(self):
        body = json.loads(watch.message('WQT', 's', 123))
        expected = base64.b64encode(hmac.new(b'123\ns', b'', hashlib.sha256).digest()).decode()
        self.assertEqual(body['sign'], expected)
        self.assertNotIn('sign', json.loads(watch.message('ok', None, 12)))

    def test_incident_retry_and_recovery(self):
        state, out = {}, []
        def send(text):
            out.append(text)
            return len(out) > 1
        for at, issues in [(0, []), (10, ['A']), (20, ['A']), (70, ['A']),
                           (80, ['A']), (90, ['B']), (100, []), (110, [])]:
            watch.deliver(state, 'test', issues, at, send)
        self.assertEqual(len(out), 4)
        self.assertIn('已恢复：A', out[2])
        self.assertIn('已恢复：B', out[3])
        self.assertEqual(state['announced'], [])

    def test_mock_receiver(self):
        with patch.object(watch, 'BOT') as config, patch('urllib.request.build_opener') as fake:
            config.stat.return_value.st_mode = 0o600
            config.read_text.return_value = '{"url":"https://open.feishu.cn/open-apis/bot/v2/hook/fixture","secret":"abc"}'
            response = fake.return_value.open.return_value.__enter__.return_value
            response.read.side_effect = [b'{"code":19022}', b'{"code":0}']
            self.assertFalse(watch.notify('test'))
            self.assertTrue(watch.notify('test'))
            config.read_text.return_value = '{"url":"https://invalid.example"}'
            with self.assertRaises(ValueError):
                watch.notify('test')
            self.assertEqual(fake.return_value.open.call_count, 2)


if __name__ == '__main__':
    unittest.main()
