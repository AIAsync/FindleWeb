"""Browser notifications for alerts (chat/push.py): the user's choice, the subscriptions, and what is pushed."""

import base64
import importlib
import json
from unittest import mock
from urllib.parse import urlparse

from django.apps import apps as django_apps
from django.contrib.auth.models import User
from django.core.management import call_command
from django.test import TestCase, override_settings
from py_vapid import Vapid01

from . import push
from .models import AlertPush, PushSubscription
from .tests import _listing, _Response


def _key():
    vapid = Vapid01()
    vapid.generate_keys()
    raw = vapid.private_key.private_numbers().private_value.to_bytes(32, 'big')
    return base64.urlsafe_b64encode(raw).rstrip(b'=').decode()


KEY = _key()
SUB = {'endpoint': 'https://fcm.googleapis.com/fcm/send/abc', 'keys': {'p256dh': 'BPkey', 'auth': 'authkey'}}


class FakeApi:
    """The alerts API as these tests need it: the alerts, and their matches (unread ones on request), newest first."""

    def __init__(self, alerts=(), items=()):
        self.alerts = [dict(alert) for alert in alerts]
        self.items = [dict(item) for item in items]

    def __call__(self, method, url, json=None, params=None, headers=None, timeout=None):
        path = urlparse(url).path
        params = params or {}
        if method == 'GET' and path == '/alerts':
            return _Response(200, {'alerts': self.alerts, 'unread': 0})
        if method == 'GET' and path == '/alerts/notifications':
            items = [item for item in self.items if not (params.get('unseen') == 'true' and item.get('seen'))]
            items.sort(key=lambda item: item['id'], reverse=True)
            return _Response(200, {'items': items[:int(params.get('limit', 24))], 'unread': len(items)})
        if method == 'POST' and path == '/alerts':
            alert = {'id': max([a['id'] for a in self.alerts] or [0]) + 1, 'query': json['query'], 'name': ''}
            self.alerts.append(alert)
            return _Response(201, {'alert': dict(alert), 'preview': {'current': 0}})
        if method == 'DELETE' and path.startswith('/alerts/'):
            return _Response(200, {})
        return _Response(404, {})


def _item(match_id, alert_id, seen=False, **listing):
    return {'id': match_id, 'alert_id': alert_id, 'matched_at': '2026-12-01T10:00:00Z', 'seen': seen,
            'listing': _listing(product_id=str(match_id), **listing)}


ALERTS = [{'id': 1, 'query': '2 xonali Chilonzor', 'name': ''}, {'id': 2, 'query': 'hovli Yunusobod', 'name': ''},
          {'id': 3, 'query': 'studio', 'name': 'Studio'}]


@override_settings(WEBPUSH_VAPID_PRIVATE_KEY=KEY)
class PushChoiceTests(TestCase):
    """Settings' choice (all / one by one / none), each alert's switch, and this browser's subscription."""

    def setUp(self):
        push._vapid.cache_clear()
        self.user = User.objects.create_user('ali', password='pass-1234-word')
        self.client.force_login(self.user)

    def tearDown(self):
        push._vapid.cache_clear()

    def api(self, fake):
        return mock.patch('chat.alerts.requests.request', side_effect=fake)

    def post(self, url, data):
        return self.client.post(url, data=json.dumps(data), content_type='application/json')

    def test_the_browser_gets_the_servers_key_and_the_choice_starts_with_every_alert(self):
        data = self.client.get('/api/push/').json()
        self.assertTrue(data['available'])
        point = base64.urlsafe_b64decode(data['public_key'] + '=' * (-len(data['public_key']) % 4))
        self.assertEqual((len(point), point[0]), (65, 4))           # an uncompressed P-256 point
        self.assertEqual((data['mode'], data['enabled_alerts']), ('all', []))

    @override_settings(WEBPUSH_VAPID_PRIVATE_KEY='')
    def test_without_a_key_on_the_server_it_says_so(self):
        push._vapid.cache_clear()
        data = self.client.get('/api/push/').json()
        self.assertEqual((data['available'], data['public_key']), (False, ''))
        self.assertEqual(self.client.post('/api/push/test/').status_code, 503)

    def test_a_browser_is_kept_once_and_pushes_start_after_the_newest_match(self):
        fake = FakeApi(ALERTS, [_item(5, 1), _item(9, 2, seen=True)])
        with self.api(fake):
            self.assertEqual(self.post('/api/push/subscription/', SUB).status_code, 200)
            self.assertEqual(self.post('/api/push/subscription/', SUB).status_code, 200)
        self.assertEqual(PushSubscription.objects.filter(user=self.user).count(), 1)
        self.assertEqual(AlertPush.objects.get(user=self.user).last_match_id, 9)
        response = self.client.delete('/api/push/subscription/', data=json.dumps({'endpoint': SUB['endpoint']}),
                                      content_type='application/json')
        self.assertEqual(response.status_code, 200)
        self.assertFalse(PushSubscription.objects.exists())

    def test_a_subscription_that_is_not_one_is_refused(self):
        self.assertEqual(self.post('/api/push/subscription/', {**SUB, 'endpoint': 'http://example.com/x'}).status_code, 400)
        self.assertEqual(self.post('/api/push/subscription/', {'endpoint': SUB['endpoint']}).status_code, 400)
        self.assertEqual(self.post('/api/push/mode/', {'mode': 'sometimes'}).status_code, 400)
        self.assertEqual(self.post('/api/push/alerts/1/', {'enabled': 'yes'}).status_code, 400)

    def test_one_alert_off_under_all_keeps_the_others_on(self):
        AlertPush.objects.create(user=self.user, mode='all', last_match_id=4)
        with self.api(FakeApi(ALERTS)):
            data = self.post('/api/push/alerts/2/', {'enabled': False}).json()
        self.assertEqual((data['mode'], data['enabled_alerts']), ('manual', [1, 3]))

    def test_one_alert_on_under_none_is_the_only_one_and_starts_from_now(self):
        AlertPush.objects.create(user=self.user, mode='none', last_match_id=4)
        data = self.post('/api/push/alerts/3/', {'enabled': True}).json()
        self.assertEqual((data['mode'], data['enabled_alerts']), ('manual', [3]))
        self.assertIsNone(AlertPush.objects.get(user=self.user).last_match_id)

    def test_settings_all_none_and_back(self):
        self.assertEqual(self.post('/api/push/mode/', {'mode': 'all'}).json()['mode'], 'all')
        self.post('/api/push/mode/', {'mode': 'none'})
        AlertPush.objects.filter(user=self.user).update(last_match_id=50)
        self.post('/api/push/mode/', {'mode': 'manual'})
        choice = AlertPush.objects.get(user=self.user)
        self.assertEqual(choice.mode, 'manual')
        self.assertIsNone(choice.last_match_id)        # what came while it was off is not pushed late

    def test_the_alerts_list_carries_each_alerts_switch(self):
        AlertPush.objects.create(user=self.user, mode='manual', enabled_alerts=[2])
        with self.api(FakeApi(ALERTS)):
            data = self.client.get('/api/alerts/').json()
        self.assertEqual([alert['push'] for alert in data['alerts']], [False, True, False])
        self.assertEqual(data['push_mode'], 'manual')

    def test_the_new_alert_forms_switch(self):
        AlertPush.objects.create(user=self.user, mode='all')
        fake = FakeApi(ALERTS[:2])
        with self.api(fake):
            created = self.post('/api/alerts/', {'query': 'uy Sergeli', 'push': False}).json()
        self.assertFalse(created['alert']['push'])
        choice = AlertPush.objects.get(user=self.user)
        self.assertEqual((choice.mode, choice.enabled_alerts), ('manual', [1, 2]))
        with self.api(fake):
            created = self.post('/api/alerts/', {'query': 'kvartira Olmazor', 'push': True}).json()
        self.assertTrue(created['alert']['push'])
        self.assertEqual(AlertPush.objects.get(user=self.user).enabled_alerts, [1, 2, 4])

    def test_without_a_choice_every_alert_notifies(self):
        with self.api(FakeApi(ALERTS)):
            data = self.client.get('/api/alerts/').json()
        self.assertEqual(data['push_mode'], 'all')
        self.assertTrue(all(alert['push'] for alert in data['alerts']))
        with self.api(FakeApi(ALERTS)):
            created = self.post('/api/alerts/', {'query': 'uy Sergeli'}).json()
        self.assertTrue(created['alert']['push'])
        self.assertEqual(AlertPush.objects.get(user=self.user).mode, 'all')

    def test_a_new_alert_notifies_like_the_others(self):
        # No switch in the form (owner, 2026-12-01): one by one a new alert starts on, "none" keeps it off
        AlertPush.objects.create(user=self.user, mode='manual', enabled_alerts=[1])
        fake = FakeApi(ALERTS[:2])
        with self.api(fake):
            created = self.post('/api/alerts/', {'query': 'uy Sergeli'}).json()
        self.assertTrue(created['alert']['push'])
        self.assertEqual(AlertPush.objects.get(user=self.user).enabled_alerts, [1, 3])
        AlertPush.objects.filter(user=self.user).update(mode='none')
        with self.api(fake):
            created = self.post('/api/alerts/', {'query': 'kvartira Olmazor'}).json()
        self.assertFalse(created['alert']['push'])
        choice = AlertPush.objects.get(user=self.user)
        self.assertEqual((choice.mode, choice.enabled_alerts), ('none', [1, 3]))

    def test_a_choice_left_at_the_old_start_becomes_every_alert(self):
        migration = importlib.import_module('chat.migrations.0006_alert_push_all')
        untouched = AlertPush.objects.create(user=self.user, mode='manual', enabled_alerts=[])
        other = User.objects.create_user('vali', password='pass-1234-word')
        chosen = AlertPush.objects.create(user=other, mode='manual', enabled_alerts=[2])
        migration.every_alert_unless_chosen(django_apps, None)
        self.assertEqual(AlertPush.objects.get(pk=untouched.pk).mode, 'all')
        self.assertEqual((AlertPush.objects.get(pk=chosen.pk).mode, AlertPush.objects.get(pk=chosen.pk).enabled_alerts),
                         ('manual', [2]))

    def test_a_deleted_alert_leaves_the_list(self):
        AlertPush.objects.create(user=self.user, mode='manual', enabled_alerts=[1, 2])
        with self.api(FakeApi(ALERTS)):
            self.assertEqual(self.client.delete('/api/alerts/2/').status_code, 200)
        self.assertEqual(AlertPush.objects.get(user=self.user).enabled_alerts, [1])

    def test_the_service_worker_is_served_from_the_root(self):
        response = self.client.get('/sw.js')
        self.assertEqual(response.status_code, 200)
        self.assertTrue(response['Content-Type'].startswith('application/javascript'))
        self.assertIn(b'showNotification', response.content)


@override_settings(WEBPUSH_VAPID_PRIVATE_KEY=KEY)
class PushSendTests(TestCase):
    """The cron run: new unread matches of the chosen alerts, one notification per alert to each browser."""

    def setUp(self):
        push._vapid.cache_clear()
        self.user = User.objects.create_user('ali', password='pass-1234-word')
        self.choice = AlertPush.objects.create(user=self.user, mode='manual', enabled_alerts=[1], last_match_id=10)
        self.browser = PushSubscription.objects.create(user=self.user, endpoint=SUB['endpoint'], p256dh='BPkey',
                                                       auth='authkey', language='en')

    def tearDown(self):
        push._vapid.cache_clear()

    def run_with(self, fake, webpush=None):
        sender = webpush or mock.MagicMock()
        with mock.patch('chat.alerts.requests.request', side_effect=fake), mock.patch('pywebpush.webpush', sender):
            sent = push.send_pending()
        return sent, sender

    def payloads(self, sender):
        return [json.loads(call.kwargs['data']) for call in sender.call_args_list]

    def test_a_first_run_without_a_start_only_sets_it(self):
        AlertPush.objects.filter(pk=self.choice.pk).update(last_match_id=None)
        sent, sender = self.run_with(FakeApi(ALERTS, [_item(11, 1), _item(12, 1)]))
        self.assertEqual(sent, 0)
        sender.assert_not_called()
        self.assertEqual(AlertPush.objects.get(pk=self.choice.pk).last_match_id, 12)

    def test_one_notification_per_chosen_alert_with_its_newest_listing(self):
        fake = FakeApi(ALERTS, [_item(9, 1), _item(11, 1, price=2500), _item(12, 2), _item(13, 1, price=3100),
                                _item(14, 1, seen=True)])
        sent, sender = self.run_with(fake)
        self.assertEqual(sent, 1)
        [payload] = self.payloads(sender)
        self.assertEqual(payload['title'], '2 xonali Chilonzor')
        self.assertIn('2 new listings', payload['body'])
        self.assertIn('3,100'.replace(',', ' '), payload['body'])     # the newest: 13
        self.assertEqual((payload['url'], payload['tag'], payload['alertId']), ('/?alert=1', 'findle-alert-1', 1))
        self.assertEqual(AlertPush.objects.get(pk=self.choice.pk).last_match_id, 13)
        # Nothing new: nothing again
        sent, sender = self.run_with(fake)
        self.assertEqual(sent, 0)

    def test_all_alerts_and_none(self):
        AlertPush.objects.filter(pk=self.choice.pk).update(mode='all')
        sent, sender = self.run_with(FakeApi(ALERTS, [_item(11, 1), _item(12, 2)]))
        self.assertEqual(sorted(p['tag'] for p in self.payloads(sender)), ['findle-alert-1', 'findle-alert-2'])
        AlertPush.objects.filter(pk=self.choice.pk).update(mode='none')
        sent, sender = self.run_with(FakeApi(ALERTS, [_item(15, 1)]))
        self.assertEqual(sent, 0)

    def test_a_browser_the_push_service_says_is_gone_is_dropped(self):
        from pywebpush import WebPushException

        gone = WebPushException('gone', response=mock.Mock(status_code=410))
        sent, _sender = self.run_with(FakeApi(ALERTS, [_item(11, 1)]), webpush=mock.MagicMock(side_effect=gone))
        self.assertEqual(sent, 0)
        self.assertFalse(PushSubscription.objects.exists())

    def test_it_is_worded_in_the_browsers_language(self):
        PushSubscription.objects.filter(pk=self.browser.pk).update(language='uz')
        sent, sender = self.run_with(FakeApi(ALERTS, [_item(11, 1)]))
        [payload] = self.payloads(sender)
        self.assertTrue(payload['body'].startswith("Yangi e'lon: "), payload['body'])

    def test_the_command_runs(self):
        with mock.patch('chat.alerts.requests.request', side_effect=FakeApi(ALERTS, [_item(11, 1)])), \
                mock.patch('pywebpush.webpush') as sender:
            call_command('send_alert_pushes', stdout=mock.MagicMock())
        sender.assert_called_once()
