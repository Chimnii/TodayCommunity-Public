from __future__ import annotations

import contextlib
import io
import json
import sqlite3
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from crawler.d1 import D1Client
from crawler.operations import record_account, record_run, statements

ROOT = Path(__file__).resolve().parents[1]
START = datetime(2026, 12, 12, 23, 50, tzinfo=timezone.utc)


class OperationsTest(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(':memory:')
        self.addCleanup(self.db.close)
        sql = (ROOT / 'cloudflare/migrations/028_operations.sql').read_text(encoding='utf-8')
        self.db.executescript(sql)
        self.db.executescript(sql)
        self.client = D1Client('test', 'db', 'inert-key')

    def add(self, minutes=0, lane='game', result=None, size=8192):
        result = result or {'status': 'completed', 'observed_sites': ['inven']}
        for sql, args in statements(lane, result, {'rows_read': 223, 'rows_written': 21},
                                    size, START + timedelta(minutes=minutes)):
            self.db.execute(sql, args)

    def state(self, lane):
        return json.loads(self.db.execute('SELECT state_json FROM operations_lanes WHERE lane=?', [lane]).fetchone()[0])

    def test_additive_across_lanes_midnight_and_rotation(self):
        self.add()
        self.add(3, 'curation', {'status': 'completed'}, 16384)
        self.add(2)
        self.add(11)
        self.assertEqual(self.db.execute('SELECT size_bytes,rows_read,rows_written,runs '
                                         'FROM operations_hourly ORDER BY hour_utc').fetchall(),
                         [(16384, 669, 63, 3), (8192, 223, 21, 1)])
        for hour in range(2, 193):
            self.add(hour * 60)
        self.add(0)  # never replace a newer slot with a late sample
        self.assertEqual(self.db.execute('SELECT count(*),sum(rows_written) FROM operations_hourly').fetchone(),
                         (192, 192 * 21))

    def test_failures_retain_last_success_without_content_and_recover(self):
        self.add()
        self.add(5, 'game', {'status': 'completed', 'missing_sites': ['inven', 'untrusted_private'],
                             'error': 'sensitive content'})
        state = self.state('game')
        self.assertEqual(state['inven']['success_at'], '2026-12-12T23:50:00Z')
        self.assertEqual(state['inven']['status'], 'failure')
        self.assertEqual(state['pipeline']['status'], 'partial')
        self.assertNotIn('sensitive', str(state))
        self.assertNotIn('private', str(state))
        self.add(9)
        self.assertEqual(self.state('game')['inven']['problem_at'], '2026-12-12T23:55:00Z')
        self.assertEqual(self.state('game')['inven']['success_at'], '2026-12-12T23:59:00Z')

    def test_ai_cooldown_and_partial_dc_are_independent(self):
        self.add(0, 'ai', {'status': 'partial', 'discovery': {'sources': [
            {'source': 'massgen', 'pages': [{'status': 'deferred'}]},
            {'source': 'hermes', 'pages': [{'status': 'ok'}]}]}})
        self.assertEqual(self.state('ai')['massgen']['status'], 'deferred')
        self.assertEqual(self.state('ai')['hermes']['status'], 'success')
        self.add(0, 'finalize', {'status': 'failed', 'results': [
            {'target': 'dcinside-singularity', 'status': 'partial'}]})
        self.assertEqual(self.state('finalize')['dcinside-singularity']['status'], 'failure')

    def test_optional_sample_uses_observed_size_and_does_not_mask_failures(self):
        with patch.object(self.client, 'batch', side_effect=RuntimeError('must stay private')) as save:
            record_run(None, {}, 'dc')
            record_run(self.client, {}, 'dc')
            save.assert_not_called()
            self.client._record_statement_usage([{'meta': {'rows_read': 12, 'rows_written': 3,
                                                            'size_after': 65536}}], ['test'])
            with contextlib.redirect_stderr(io.StringIO()) as stream:
                record_run(self.client, {'status': 'failed'}, 'dc')
            self.assertNotIn('private', stream.getvalue())
            self.assertEqual(save.call_args.args[0][0][1][2:5], [65536, 12, 3])

    def test_analytics_snapshots_are_separate_and_rotate(self):
        with patch('crawler.operations._read_account_daily_usage') as read, patch.object(
                self.client, 'execute', side_effect=lambda sql, args, **_: self.db.execute(sql, args)):
            for offset in [*range(9), 0]:
                day = START.date() + timedelta(days=offset)
                read.return_value = {'utc_day': day.isoformat(), 'rows_written': 100, 'rows_read': offset}
                record_account(self.client, 'private', day)
        self.assertEqual(self.db.execute('SELECT count(*), min(rows_read),max(rows_read) '
                                         'FROM operations_account').fetchone(), (8, 1, 8))
        self.assertEqual(self.db.execute('SELECT count(*) FROM operations_hourly').fetchone(), (0,))
