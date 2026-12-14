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

    def test_application_message(self):
        cfg = {'mode': 'app', 'app_id': 'cli_fake', 'app_secret': 'fixture',
               'chat_id': 'oc_group', 'chat_name': 'private'}
        with patch.object(watch, 'load_bot', return_value=cfg), patch.object(watch, 'feishu_api') as api:
            api.side_effect = [{'tenant_access_token': 'temporary'},
                               {'data': {'name': 'private', 'external': False}},
                               {'data': {'message_id': 'om_test', 'chat_id': 'oc_group'}}]
            self.assertTrue(watch.notify('巡检异常'))
            path, body, token = api.call_args.args
            self.assertEqual(path, 'im/v1/messages?receive_id_type=chat_id')
            self.assertEqual(token, 'temporary')
            self.assertEqual(body['receive_id'], cfg['chat_id'])
            self.assertEqual(json.loads(body['content']), {'text': '巡检异常'})
            self.assertNotIn('fixture', str(body))
            self.assertLessEqual(len(body['uuid']), 50)

    def test_fail_closed(self):
        cfg = {'mode': 'app', 'app_id': 'cli_fake', 'app_secret': 'fixture',
               'chat_id': 'oc_group', 'chat_name': 'private'}
        with patch.object(watch, 'load_bot', return_value=cfg), patch.object(watch, 'feishu_api') as api:
            for name, external in [('other', False), ('private', True), ('private', None)]:
                api.side_effect = [{'tenant_access_token': 'temporary'},
                                   {'data': {'name': name, 'external': external}}]
                state = {}
                watch.deliver(state, 'probe', ['A'], 100, watch.notify)
                self.assertNotIn('announced', state)
                self.assertEqual(api.call_count, 2)
                api.reset_mock()
            api.side_effect = [{'tenant_access_token': ''}]
            with self.assertRaises(ValueError):
                watch.notify('test')
            api.side_effect = [{'tenant_access_token': 'temporary'},
                               {'data': {'name': 'private', 'external': False}},
                               {'data': {'message_id': 'om_test', 'chat_id': 'oc_other'}}]
            self.assertFalse(watch.notify('test'))

    def test_retry_keeps_event_and_reports_recovery(self):
        state, out = {}, []
        def send(text):
            out.append(text)
            return len(out) == 3
        for now, issues in [(0, ['A']), (120, ['A']), (240, []), (360, [])]:
            watch.deliver(state, 'production', issues, now, send)
        self.assertEqual(len(out), 3)
        self.assertEqual(out[0], out[1])
        self.assertIn('已恢复', out[2])
        self.assertEqual(state['announced'], [])
        self.assertNotIn('pending', state)

    def test_api_error_body_not_logged(self):
        with patch('urllib.request.build_opener') as fake:
            fake.return_value.open.return_value.__enter__.return_value.read.return_value = (
                b'{"code":999,"msg":"fixture-secret"}')
            with self.assertRaisesRegex(ValueError, '^Feishu request rejected$'):
                watch.feishu_api('im/v1/chats/oc_group', token='fixture-token')

    def test_mock_receiver(self):
        with patch.object(watch, 'BOT') as config, patch('urllib.request.build_opener') as fake:
            config.is_symlink.return_value = False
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
