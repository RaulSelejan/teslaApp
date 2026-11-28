import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock
from urllib.parse import parse_qs, urlsplit

import charge_journal
from charging_history import history_page
import power_house as app
from tesla_session import HISTORY_SCOPE, SCOPE, Session


VIN = '5YJ3E1EA0KF000010'
OTHER = '5YJ3E1EA0KF000011'
START = '2026-01-18T22:00:00+02:00'
STOP = '2026-01-18T22:30:00+02:00'
RECORD = dict(vin=VIN, sessionId=11, siteLocationName='private site', chargeStartDateTime=START,
              chargeStopDateTime=STOP, fees=[dict(feeType='CHARGING', uom='kWh', usageBase=15.5),
                                             dict(feeType='PARKING', uom='min', usageBase=5)])


class ChargeTests(unittest.TestCase):
    def session(self):
        request = Mock()
        s = Session(request, app.safe_error, Mock(), app.AUTH, app.BASE, app.ROOT)
        s.configure(dict(client_id='fixture', secret='fixture-secret'))
        return s, request

    def connect(self, s, request, scopes):
        q = parse_qs(urlsplit(s.signin(False, history=True)).query)
        self.assertEqual(q['scope'][0], SCOPE + ' ' + HISTORY_SCOPE)
        request.side_effect = [(200, dict(access_token='access', refresh_token='refresh', expires_in=3600, scope=scopes)),
                               (200, dict(response=[dict(vin=VIN, state='online')]))]
        self.assertEqual(s.callback(dict(state=q['state'], code=['fixture-code'])), '/#battery')
        return next(iter(s.cars))

    def test_history_scope_only_by_consent_and_get_only(self):
        s, request = self.session()
        result = s.action(dict(op='charging_history', car='fake'))
        self.assertIn('history_error', result)
        request.assert_not_called()
        key = self.connect(s, request, SCOPE + ' ' + HISTORY_SCOPE)
        request.side_effect = [(200, dict(data=[RECORD], hasMoreData=True))]
        result = s.action(dict(op='charging_history', car=key, page=2))
        self.assertTrue(result['history_granted'])
        self.assertTrue(result['charge_page']['more'])
        self.assertEqual(result['charge_page']['records'][0]['energy'], 15.5)
        url, data, token, _ = request.call_args.args
        self.assertEqual(urlsplit(url).path, '/api/1/dx/charging/history')
        self.assertEqual(parse_qs(urlsplit(url).query), dict(vin=[VIN], pageNo=['2'], pageSize=['25']))
        self.assertIsNone(data)
        self.assertEqual(token, 'access')
        for private in [VIN, 'private site', 'fixture-secret', '"access"', '"refresh"']:
            self.assertNotIn(private, json.dumps(result))
        with self.assertRaisesRegex(ValueError, 'Unknown operation'):
            s.action(dict(op='charge_start', car=key))
        count = request.call_count
        self.assertIn('history_error',s.action(dict(op='charging_history', car=key, page=-1)))
        self.assertEqual(count,request.call_count)

    def test_optional_denial_preserves_existing_owner(self):
        s, request = self.session()
        key = self.connect(s,request,SCOPE)
        self.assertFalse(s.history_granted)
        q = parse_qs(urlsplit(s.signin(False,history=True)).query)
        s.callback(dict(state=q['state'],error=['access_denied']))
        self.assertIn(key,s.cars)
        self.assertEqual(s.refresh,'refresh')
        self.assertIn('failed',s.history_notice)
        self.assertIn('history_error',s.action(dict(op='charging_history',car=key)))
        self.assertEqual(request.call_count,2)

    def test_history_skips_foreign_and_undated_rows_preserves_missing_kwh(self):
        rows = [RECORD, RECORD, dict(RECORD, vin=OTHER), dict(RECORD, vin=None), dict(RECORD, chargeStartDateTime='?'),
                dict(RECORD, sessionId=21, fees=[dict(feeType='CHARGING', uom='min', usageBase=42)]),
                dict(RECORD, sessionId=22, fees=[dict(feeType='CHARGING', uom='kWh', usageBase=0)])]
        page = history_page({'response':{'data':rows, 'totalResults':8}}, VIN, 1)
        self.assertFalse(page['more'])
        self.assertEqual(page['skipped'],3)
        self.assertEqual([r['energy'] for r in page['records']],[15.5,None,0])
        self.assertEqual(page['records'][0]['end'] - page['records'][0]['start'],1800000)
        with self.assertRaises(ValueError):
            history_page({'response':{'unexpected':[]}},VIN,1)

    def test_journal_is_scoped_atomic_and_idempotent(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self.assertEqual(charge_journal.load(root, VIN),[])
            self.assertFalse((root / '.power-house').exists())
            row = history_page({'data':[RECORD]}, VIN, 1)['records'][0]
            measured = dict(row, id='w-test', source='window', startSoc=10, endSoc=30, peak=31)
            for _ in range(2):
                charge_journal.save(root,VIN,[row, measured])
            saved = charge_journal.load(root,VIN)
            self.assertEqual(len(saved),2)
            self.assertEqual(next(r for r in saved if r['source']=='window')['endSoc'],30)
            self.assertEqual(charge_journal.load(root,OTHER),[])
            with self.assertRaises(ValueError):
                charge_journal.save(root,VIN,[dict(row,energy=99),dict(row,energy=-1)])
            self.assertEqual(saved,charge_journal.load(root,VIN))
            raw = (root / '.power-house' / 'charging.sqlite3').read_bytes()
            self.assertNotIn(VIN.encode(),raw)
            self.assertNotIn(b'private site',raw)
