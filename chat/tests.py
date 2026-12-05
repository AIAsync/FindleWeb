import json
from unittest import mock

from django.conf import settings
from django.contrib.auth.models import User
from django.test import TestCase, override_settings
from django.urls import reverse

from . import alerts, pages, region, views
from .models import AlertOwner


class _Response:
    def __init__(self, status, body):
        self.status_code = status
        self._body = body
        self.text = json.dumps(body)

    def json(self):
        if self._body is None:
            raise ValueError('no body')
        return self._body


def _listing(**extra):
    return {'product_id': '42', 'title': '371 Waller St', 'price': 3800, 'currency': 'USD', 'region': 'San Francisco',
            'district': 'Hayes Valley', 'transaction_type': 'Rent', 'structured': {'rooms': 1, 'bathrooms': 1},
            'site_name': 'zillow_rentals', 'product_url': 'https://example.com/42', **extra}


class AlertsApiTests(TestCase):
    """The Alerts tab proxies the Findle API with a per-user key; the API itself never sees a user id."""

    def setUp(self):
        self.user = User.objects.create_user('ali', password='pass-1234-word')
        self.client.force_login(self.user)

    def call(self, response):
        return mock.patch('chat.alerts.requests.request', return_value=response)

    def test_signed_out_users_get_json_401(self):
        self.client.logout()
        with self.call(_Response(200, {})) as api:
            response = self.client.get('/api/alerts/')
        self.assertEqual(response.status_code, 401)
        self.assertEqual(response.json()['status'], 'error')
        api.assert_not_called()

    def test_owner_key_is_random_stable_and_per_user(self):
        with self.call(_Response(200, {'alerts': [], 'unread': 0})) as api:
            self.client.get('/api/alerts/')
            self.client.get('/api/alerts/')
        keys = [call.kwargs['headers']['X-Alert-Owner'] for call in api.call_args_list]
        self.assertEqual(keys[0], keys[1])
        self.assertEqual(keys[0], AlertOwner.objects.get(user=self.user).key)
        self.assertGreaterEqual(len(keys[0]), 16)

        other = User.objects.create_user('vali', password='pass-1234-word')
        self.client.force_login(other)
        with self.call(_Response(200, {'alerts': [], 'unread': 0})) as api:
            self.client.get('/api/alerts/')
        self.assertNotEqual(api.call_args.kwargs['headers']['X-Alert-Owner'], keys[0])

    def test_create_forwards_the_description_and_the_interface_language(self):
        body = {'alert': {'id': 7, 'query': '2 bedroom in Mission', 'conditions': []}, 'preview': {'current': 12}}
        with self.call(_Response(201, body)) as api:
            response = self.client.post('/api/alerts/', data=json.dumps({'query': '  2 bedroom in Mission  '}),
                                        content_type='application/json')
        self.assertEqual(response.status_code, 201)
        self.assertEqual(response.json()['alert']['id'], 7)
        self.assertEqual(response.json()['preview'], {'current': 12})
        sent = api.call_args.kwargs['json']
        self.assertEqual(sent['query'], '2 bedroom in Mission')
        self.assertIn(sent['language'], ('uz', 'en'))
        self.assertEqual(api.call_args.args[:2], ('POST', f'{alerts.FINDLE_API_BASE}/alerts'))

    def test_the_api_reason_reaches_the_user(self):
        detail = {'code': 'no_conditions', 'message': 'No concrete condition found.'}
        with self.call(_Response(422, {'detail': detail})):
            response = self.client.post('/api/alerts/', data=json.dumps({'query': 'nice'}),
                                        content_type='application/json')
        self.assertEqual(response.status_code, 422)
        self.assertEqual(response.json()['message'], 'No concrete condition found.')
        self.assertEqual(response.json()['code'], 'no_conditions')

    def test_empty_description_is_not_sent(self):
        with self.call(_Response(201, {})) as api:
            response = self.client.post('/api/alerts/', data=json.dumps({'query': '   '}),
                                        content_type='application/json')
        self.assertEqual(response.status_code, 400)
        api.assert_not_called()

    def test_api_down_is_a_short_message_not_a_trace(self):
        with mock.patch('chat.alerts.requests.request', side_effect=ConnectionError('refused')):
            response = self.client.get('/api/alerts/')
        self.assertEqual(response.status_code, 502)
        self.assertNotIn('refused', response.json()['message'])

    def test_notifications_are_search_cards(self):
        body = {'items': [{'id': 9, 'alert_id': 7, 'matched_at': '2026-11-13T10:00:00Z', 'seen': False,
                           'listing': _listing()}], 'unread': 1, 'next_before': None}
        with self.call(_Response(200, body)) as api:
            response = self.client.get('/api/alerts/notifications/?alert_id=7&limit=500&before=abc')
        self.assertEqual(api.call_args.kwargs['params'], {'limit': 48, 'alert_id': 7})
        (item,) = response.json()['items']
        self.assertEqual(item['card']['title'], '371 Waller St')
        self.assertEqual(item['card']['units'], 'us')
        self.assertEqual((item['id'], item['alert_id'], item['seen']), (9, 7, False))

    def test_pause_rename_and_delete(self):
        with self.call(_Response(200, {'alert': {'id': 7, 'active': False}})) as api:
            response = self.client.patch('/api/alerts/7/', data=json.dumps({'active': False, 'extra': 'x'}),
                                         content_type='application/json')
        self.assertEqual(response.json()['alert']['active'], False)
        self.assertEqual(api.call_args.args[:2], ('PATCH', f'{alerts.FINDLE_API_BASE}/alerts/7'))
        self.assertNotIn('extra', api.call_args.kwargs['json'])
        with self.call(_Response(404, {'detail': {'code': 'not_found', 'message': 'Alert not found.'}})):
            self.assertEqual(self.client.delete('/api/alerts/8/').status_code, 404)

    def test_seen_and_unread(self):
        with self.call(_Response(200, {'updated': 3, 'unread': 0})) as api:
            response = self.client.post('/api/alerts/notifications/seen/', data=json.dumps({'alert_id': 7}),
                                        content_type='application/json')
        self.assertEqual(response.json()['unread'], 0)
        self.assertEqual(api.call_args.kwargs['json'], {'alert_id': 7})
        with self.call(_Response(200, {'unread': 5})):
            self.assertEqual(self.client.get('/api/alerts/unread/').json()['unread'], 5)
        with self.call(_Response(503, None)):
            self.assertEqual(self.client.get('/api/alerts/unread/').json(), {'status': 'error', 'unread': 0})

    def test_service_key_is_sent_when_configured(self):
        with mock.patch.object(alerts, 'ALERTS_KEY', 'service-secret'), \
                self.call(_Response(200, {'unread': 0})) as api:
            self.client.get('/api/alerts/unread/')
        self.assertEqual(api.call_args.kwargs['headers']['X-Alerts-Key'], 'service-secret')


class UsageTests(TestCase):
    """static/js/usage.js reports clicks and active seconds; daily counters per browser, no typed text."""

    VISITOR = 'a1b2c3d4e5f6a7b8c9d0e1f2'

    def report(self, client=None, **data):
        payload = {'visitor': self.VISITOR, 'seconds': 0, 'clicks': {}, **data}
        return (client or self.client).post('/api/usage/', {'data': json.dumps(payload)})

    def test_anonymous_visitor_is_counted_without_a_user(self):
        from .models import UsageClick, UsageDay

        self.assertEqual(self.report(seconds=45, clicks={'#send-btn': 2, '#tab-map': 1}).status_code, 204)
        self.assertEqual(self.report(seconds=60, clicks={'#send-btn': 1}).status_code, 204)
        day = UsageDay.objects.get(visitor=self.VISITOR)
        self.assertEqual((day.seconds, day.clicks, day.user), (105, 4, None))
        counts = dict(UsageClick.objects.filter(visitor=self.VISITOR).values_list('target', 'count'))
        self.assertEqual(counts, {'#send-btn': 3, '#tab-map': 1})

    def test_signed_in_user_owns_the_browser_day(self):
        from .models import UsageClick, UsageDay

        self.report(seconds=30)
        user = User.objects.create_user('alice', password='pw-123456')
        self.client.force_login(user)
        self.report(seconds=30, clicks={'#tab-alert': 1})
        self.assertEqual(UsageDay.objects.get(visitor=self.VISITOR).user, user)
        self.assertEqual(UsageClick.objects.get(target='#tab-alert').user, user)

    def test_reports_are_bounded(self):
        from .models import UsageClick, UsageDay

        clicks = {f'.button-{i}': 1000 for i in range(80)}
        self.report(seconds=100000, clicks=clicks)
        day = UsageDay.objects.get(visitor=self.VISITOR)
        self.assertEqual(day.seconds, 120)
        self.assertEqual(UsageClick.objects.count(), 50)
        self.assertEqual(day.clicks, 50 * 200)

    def test_bad_reports_are_rejected(self):
        self.assertEqual(self.report(visitor='short').status_code, 400)
        self.assertEqual(self.client.post('/api/usage/', {'data': 'not json'}).status_code, 400)
        self.assertEqual(self.client.get('/api/usage/').status_code, 405)

    def test_csrf_token_from_the_page_is_required(self):
        from django.test import Client, override_settings

        # Pages use the manifest storage in settings; tests have no collected static files
        plain = {'default': {'BACKEND': 'django.core.files.storage.FileSystemStorage'},
                 'staticfiles': {'BACKEND': 'django.contrib.staticfiles.storage.StaticFilesStorage'}}
        with override_settings(STORAGES=plain):
            self._csrf_flow(Client(enforce_csrf_checks=True))

    def _csrf_flow(self, client):

        self.assertEqual(self.report(client, seconds=15).status_code, 403)
        page = client.get('/')
        self.assertContains(page, 'js/usage.js')
        token = page.content.decode().split('name="csrf-token" content="', 1)[1].split('"', 1)[0]
        payload = {'visitor': self.VISITOR, 'seconds': 15, 'clicks': {}}
        response = client.post('/api/usage/', {'csrfmiddlewaretoken': token, 'data': json.dumps(payload)})
        self.assertEqual(response.status_code, 204)


# Pages use the manifest static storage in settings; tests have no collected static files
PLAIN_STORAGES = {'default': {'BACKEND': 'django.core.files.storage.FileSystemStorage'},
                  'staticfiles': {'BACKEND': 'django.contrib.staticfiles.storage.StaticFilesStorage'}}


@override_settings(STORAGES=PLAIN_STORAGES)
class InfoPageTests(TestCase):
    """Help, Terms of Service, Privacy Policy and About: one template per language (chat/pages.py)."""

    TITLES = {
        'en': {'help': 'Help', 'terms': 'Terms of Service', 'privacy': 'Privacy Policy', 'about': 'About Findle AI'},
        'uz': {'help': 'Yordam', 'terms': 'Foydalanish shartlari', 'privacy': 'Maxfiylik siyosati',
               'about': 'Findle AI haqida'},
    }

    def get(self, url, language=None):
        if language:
            self.client.cookies['django_language'] = language
        return self.client.get(url)

    def test_every_page_renders_in_both_languages(self):
        for language, titles in self.TITLES.items():
            for page, title in titles.items():
                with self.subTest(language=language, page=page):
                    response = self.get(reverse(page), language)
                    self.assertEqual(response.status_code, 200)
                    self.assertContains(response, f'<title>{title} · Findle AI</title>', html=False)
                    self.assertContains(response, 'js/usage.js')
                    # Every page links to the other three, and marks itself
                    for other in pages.PAGES:
                        self.assertContains(response, f'href="{reverse(other)}"')
                    self.assertContains(response, f'href="{reverse(page)}" aria-current="page"')

    def test_a_language_without_its_own_page_falls_back_to_english(self):
        with mock.patch.object(pages, 'get_language', return_value='ru'):
            response = self.client.get(reverse('privacy'))
        self.assertContains(response, '<h1>Privacy Policy</h1>', html=False)

    def test_about_describes_the_san_francisco_rental_search(self):
        uz = self.get(reverse('about'), 'uz')
        self.assertContains(uz, "San-Fransisko ijara e'lonlari")
        self.assertContains(uz, 'Aqlli saralash')
        en = self.get(reverse('about'), 'en')
        self.assertContains(en, 'San Francisco rentals')
        self.assertContains(en, 'How it works')
        for response in (uz, en):
            text = response.content.decode().lower()
            # The old marketplace text, the market analysis card and the pricing are gone
            for word in ("o'zbekiston", 'uzbekistan', 'bozor tahlili', 'market analysis', 'tez orada', 'coming soon',
                         'tarif', 'obuna', 'premium', 'subscription', 'pricing', "so'm"):
                self.assertNotIn(word, text)

    def test_home_links_the_pages_and_has_no_subscription(self):
        for user in (None, User.objects.create_user('alice', password='pw-123456')):
            if user:
                self.client.force_login(user)
            response = self.client.get('/')
            for page in pages.PAGES:
                self.assertContains(response, f'href="{reverse(page)}"')
            self.assertNotContains(response, 'Subscription')
            self.assertNotContains(response, 'Obuna')


@override_settings(STORAGES=PLAIN_STORAGES)
class UsRentalsTests(TestCase):
    """Rentals from the whole US: the place comes only from the query, there is no city picker."""

    def test_no_city_picker_and_no_city_is_sent_with_a_search(self):
        self.assertNotIn('region-picker', self.client.get('/').content.decode())
        with mock.patch('chat.views.requests.post', return_value=_Response(200, {'results': []})) as post:
            self.client.post('/api/chat/', data=json.dumps({'prompt': '2 bedroom in Chicago'}),
                             content_type='application/json')
        sent = post.call_args.kwargs['json']
        self.assertEqual(sent['query'], '2 bedroom in Chicago')
        self.assertNotIn('region', sent)
        self.assertEqual(self.client.get('/api/regions/').status_code, 404)

    def test_every_us_city_gets_us_units_and_english_titles(self):
        self.assertTrue(region.is_us_region('San Francisco') and region.is_us_region('Chicago, IL'))
        self.assertFalse(region.is_us_region('Tashkent') or region.is_us_region('Foo, XX'))
        self.assertEqual(views._build_card(_listing(region='Chicago, IL'))['units'], 'us')
        self.assertEqual(views._build_card(_listing(region='Tashkent'))['units'], 'metric')
        point = views._map_point({'product_id': '1', 'region': 'Chicago, IL', 'rooms': 2})
        self.assertEqual(point['title'], '2 bd apartment · Chicago, IL')

    def test_nationwide_sources_have_their_site_names(self):
        self.assertEqual(views._build_card(_listing(site_name='padmapper_us'))['site_label'], 'PadMapper')
        self.assertEqual(views._build_card(_listing(site_name='craigslist_us'))['site_label'], 'Craigslist')

    def test_uzbek_sources_and_telegram_have_a_logo_before_their_name(self):
        def card(site):
            built = views._build_card(_listing(site_name=site, region='Tashkent'))
            return built['site_label'], built['site_logo']
        self.assertEqual(card('birbir_uz'), ('Birbir', 'birbir_uz'))
        # A site's name only, never its domain
        self.assertEqual(card('uybor_uz'), ('Uybor', 'uybor_uz'))
        self.assertEqual(card('joymee_uz'), ('Joymee', 'joymee_uz'))
        self.assertEqual(card('olx_uz'), ('OLX', 'olx_uz'))
        self.assertEqual(card('realt24_uz'), ('Realt24', 'realt24_uz'))
        self.assertEqual(card('realting_uz'), ('Realting', 'realting_uz'))
        self.assertEqual(card('mybooking_uz'), ('MyBooking', 'mybooking_uz'))
        self.assertEqual(card('turar_uz'), ('Turar', 'turar_uz'))
        self.assertEqual(card('highlife_uz'), ('High Life', 'highlife_uz'))
        self.assertEqual(card('hurma_uz'), ('Hurma', 'hurma_uz'))
        self.assertFalse([label for label in views._SITE_LABELS.values() if label.lower().endswith(('.uz', '.com'))])
        self.assertEqual(card('telegram'), ('Telegram', 'telegram'))
        self.assertEqual(card('zillow_rentals'), ('Zillow', ''))
        # Every logo the card can name is drawn by the stylesheet (a site's favicon, kept in static)
        css = (settings.BASE_DIR / 'static' / 'css' / 'style.css').read_text(encoding='utf-8')
        for site in views._SITE_LOGOS - {'telegram'}:
            self.assertIn(f".sr-site-logo--{site} {{ background-image: url('../images/sites/{site}.png'); }}", css)
            self.assertTrue((settings.BASE_DIR / 'static' / 'images' / 'sites' / f'{site}.png').is_file(), site)

    def test_map_points_use_the_units_of_their_country(self):
        tashkent = views._map_point({'region': 'Tashkent', 'rooms': 3, 'total_area': 80.4})
        self.assertEqual((tashkent['units'], tashkent['total_area'], tashkent['area_sqft']), ('metric', 80, None))
        sf = views._map_point({'region': 'San Francisco', 'rooms': 1, 'total_area': 60})
        self.assertEqual((sf['units'], sf['total_area'], sf['area_sqft']), ('us', None, 646))

    def test_map_points_are_sent_compressed(self):
        api = {'points': [{'product_id': str(i), 'lat': 41.3, 'lon': 69.2, 'region': 'Tashkent', 'title': 'Kvartira'}
                          for i in range(50)], 'near': [], 'total': 50, 'shown': 50, 'located': 50}
        with mock.patch('chat.views.requests.get', return_value=_Response(200, api)):
            response = self.client.get('/api/geo/search/abcdef123456/', HTTP_ACCEPT_ENCODING='gzip')
        self.assertEqual(response['Content-Encoding'], 'gzip')

    def test_an_expired_map_runs_the_query_again(self):
        api = {'points': [{'product_id': '7', 'lat': 41.36, 'lon': 69.29, 'approximate': True, 'region': 'Tashkent'}],
               'near': [], 'total': 1, 'shown': 1, 'located': 1}
        gets = [_Response(404, {'detail': 'expired'}), _Response(200, api)]
        fresh = _Response(200, {'results': [], 'page': {'search_id': 'fedcba654321'}})
        with mock.patch('chat.views.requests.get', side_effect=gets) as get, \
                mock.patch('chat.views.requests.post', return_value=fresh) as post:
            data = self.client.get('/api/geo/search/abcdef123456/', {'q': 'Yunusobodda kvartira'}).json()
        self.assertEqual([p['product_id'] for p in data['points']], ['7'])
        self.assertEqual(post.call_args.kwargs['json']['query'], 'Yunusobodda kvartira')
        self.assertEqual(post.call_args.kwargs['json']['assist'], 'off')
        self.assertTrue(get.call_args_list[1].args[0].endswith('/geo/search/fedcba654321'))

    def test_an_expired_map_without_its_query_stays_expired(self):
        with mock.patch('chat.views.requests.get', return_value=_Response(404, {'detail': 'expired'})), \
                mock.patch('chat.views.requests.post') as post:
            response = self.client.get('/api/geo/search/abcdef123456/')
        self.assertEqual(response.status_code, 404)
        post.assert_not_called()

    def test_the_map_gets_the_neighborhood_outline_and_what_to_fit(self):
        api = {'points': [{'product_id': '1', 'lat': 37.76, 'lon': -122.415, 'region': 'San Francisco'}],
               'near': [], 'total': 1, 'shown': 1, 'located': 1, 'bounds': [[37.76, -122.415], [37.76, -122.415]],
               'focus': [[37.748, -122.426], [37.770, -122.405]],
               'area': {'names': ['Mission'], 'rings': [[[37.748, -122.426], [37.770, -122.426], [37.770, -122.405]]]}}
        with mock.patch('chat.views.requests.get', return_value=_Response(200, api)):
            data = self.client.get('/api/geo/search/abcdef123456/').json()
        self.assertEqual(data['focus'], api['focus'])
        self.assertEqual(data['area']['names'], ['Mission'])


class AgentReplyTests(TestCase):
    """A reply (@) asks about a listing already on screen: it is answered from that listing, never searched again."""

    def test_a_reply_sends_the_listing_and_runs_no_search(self):
        chat = {'reply': 'E\'londa konditsioner yo\'q deb yozilgan [1].', 'source': 'llm', 'intent': 'search',
                'tool_calls': [{'name': 'listings', 'arguments': {'product_ids': ['42']}, 'ok': True, 'total': 1},
                               {'name': 'statistics', 'arguments': {'query': 'Hayes Valley 1 bedroom'}, 'ok': True,
                                'total': 30}],
                'results': [_listing()], 'sources': [{'ref': 1, 'product_id': '42', 'title': '371 Waller St'}],
                'meta': {'stop_reason': 'answer'}}
        with mock.patch('chat.views.requests.post', return_value=_Response(200, chat)) as post:
            data = self.client.post('/api/ai-chat/', json.dumps({
                'prompt': 'konditsioner bormi?', 'context_product': {'product_id': '42', 'title': '371 Waller St'},
                'session_id': 'w-test-session',
            }), content_type='application/json').json()

        self.assertEqual([c.args[0].rsplit('/', 1)[-1] for c in post.call_args_list], ['chat'])
        self.assertEqual(post.call_args.kwargs['json']['product_ids'], ['42'])
        self.assertEqual([p['product_id'] for p in data['products']], ['42'])
        self.assertIsNone(data['page'])
        self.assertEqual(data['search_query'], '')

    def test_a_plain_follow_up_still_gets_its_full_list(self):
        chat = {'reply': 'Topildi.', 'source': 'llm',
                'tool_calls': [{'name': 'search', 'arguments': {'query': 'Mission 2 bedroom'}, 'ok': True, 'total': 5}],
                'results': [_listing()], 'meta': {}}
        listing = _Response(200, {'results': [_listing(product_id='7')], 'page': {'page': 1, 'search_id': 'abc'}})
        with mock.patch('chat.views.requests.post', side_effect=[_Response(200, chat), listing]) as post:
            data = self.client.post('/api/ai-chat/', json.dumps({'prompt': 'Missionda-chi?'}),
                                    content_type='application/json').json()

        self.assertEqual(post.call_args.kwargs['json']['query'], 'Mission 2 bedroom')
        self.assertEqual(data['search_query'], 'Mission 2 bedroom')
        self.assertEqual([p['product_id'] for p in data['products']], ['7'])


class CardTagTests(TestCase):
    """Cards show the listing's fields as tags in place of the source's title."""

    def test_a_tashkent_listing_gets_uzbek_tags_most_telling_first(self):
        row = {'product_id': 'tg1', 'title': '🏠 IJARA | TOSHKENT7️⃣', 'region': 'Tashkent', 'district': 'Chilanzar',
               'category_title': 'apartments', 'transaction_type': 'Rent', 'total_area': 65, 'realtor_is': False,
               'structured': {'rooms': 2, 'floor': 3, 'total_floors': 9, 'condition': 'Euro repair',
                              'furnished': True, 'gas': True, 'water': True, 'parking': False}}
        from django.utils import translation
        with translation.override('uz'):
            card = views._build_card(row)
        # Eight at most: "Suv" is cut, and a "no" amenity (parking) is never a tag
        self.assertEqual(card['tags'], ['Kvartira · Ijara', '2 xonali', '65 m²', '3/9 qavat', 'Evroremont',
                                        'Mebelli', 'Gaz', 'Suv'])
        self.assertEqual(card['title'], '🏠 IJARA | TOSHKENT7️⃣')     # kept for the @ list and the map
        # Who posted it: next to the price, not a tag
        self.assertEqual((card['advertiser'], card['advertiser_label']), ('owner', 'Egasidan'))

    def test_who_posted_it_sits_next_to_the_price_with_the_reason(self):
        from django.utils import translation
        rows = [
            ({'advertiser': 'broker', 'advertiser_by': 'phone', 'advertiser_count': 37}, ('broker', 'Broker'), '37'),
            ({'advertiser': 'realtor', 'advertiser_by': 'text'}, ('realtor', 'Rieltor'), "E'londa"),
            ({'advertiser': 'agent', 'advertiser_by': 'site'}, ('agent', 'Agent'), 'Saytda'),
            ({'advertiser': 'owner', 'advertiser_by': 'profile', 'advertiser_count': 1}, ('owner', 'Egasidan'), '1'),
            ({}, ('', ''), ''),
        ]
        for extra, expected, note in rows:
            with translation.override('uz'):
                card = views._build_card(_listing(region='Tashkent', **extra))
            self.assertEqual((card['advertiser'], card['advertiser_label']), expected)
            self.assertIn(note, card['advertiser_note'])

    def test_a_us_listing_gets_us_units_in_english(self):
        row = _listing(category_title='apartments', total_area=78.97,
                       structured={'rooms': 0, 'bathrooms': 1, 'rent_period': 'monthly', 'kitchen': True})
        from django.utils import translation
        with translation.override('en'):
            self.assertEqual(views._build_card(row)['tags'], ['Apartment · Rent', 'Studio', '1 ba', '850 sq ft',
                                                             'Kitchen'])
        with translation.override('uz'):
            self.assertEqual(views._build_card(row)['tags'][:3], ['Kvartira · Ijara', 'Studiya', '1 hammom'])

    def test_daily_rent_and_a_floor_without_the_building_height(self):
        row = {'product_id': '9', 'region': 'Tashkent', 'category_title': 'rooms', 'transaction_type': 'Rent',
               'structured': {'rent_period': 'daily', 'floor': 2, 'year_built': 2015}}
        self.assertEqual(views._build_card(row)['tags'], ['Room · Daily rent', 'Floor 2', 'Built 2015'])

    def test_a_roommate_place_says_who_for_how_many_and_that_the_price_is_one_persons(self):
        """FindleAI rooms (2026-12-05): "Qizlarga sheriklikka joy ... 1 ta qiz olinadi, kishi boshiga 900 ming"."""
        row = {'product_id': 'tg2', 'region': 'Tashkent', 'category_title': 'rooms', 'transaction_type': 'Rent',
               'structured': {'rooms': 2, 'tenant_gender': 'Female', 'people_needed': 2, 'price_per_person': True}}
        from django.utils import translation
        with translation.override('uz'):
            self.assertEqual(views._build_card(row)['tags'][:5],
                             ['Xona · Ijara', 'Qizlarga', '2 kishi kerak', 'Narx 1 kishiga', '2 xonali'])
        row['structured'] = {'tenant_gender': 'Male', 'people_needed': 1}
        with translation.override('en'):
            self.assertEqual(views._build_card(row)['tags'], ['Room · Rent', 'For men', '1 person wanted'])

    def test_the_fields_the_query_stressed_lead_the_tags(self):
        """Owner (2026-12-05): the query's most stressed field first, the rest in that order.
        "Chilonzorda mebelli 2 xonali kvartira, albatta gaz bo'lsin" → FindleAI focus rooms, gas, furnished."""
        row = {'product_id': 'tg1', 'region': 'Tashkent', 'category_title': 'apartments', 'transaction_type': 'Rent',
               'total_area': 65,
               'structured': {'rooms': 2, 'floor': 3, 'total_floors': 9, 'condition': 'Euro repair',
                              'furnished': True, 'gas': True, 'water': True}}
        from django.utils import translation
        with translation.override('uz'):
            plain = views._build_card(row)['tags']
            stressed = views._build_card(row, ('district', 'rooms', 'price', 'gas', 'region', 'furnished'))['tags']
            # A field with no tag of its own (the floor's height, a daily rent) moves the tag that shows it
            floors = views._build_card(row, ('total_floors', 'rent_period'))['tags']
        self.assertEqual(plain[:3], ['Kvartira · Ijara', '2 xonali', '65 m²'])
        self.assertEqual(stressed, ['2 xonali', 'Gaz', 'Mebelli', 'Kvartira · Ijara', '65 m²', '3/9 qavat',
                                    'Evroremont', 'Suv'])
        self.assertEqual(floors[:2], ['3/9 qavat', 'Kvartira · Ijara'])

    def test_a_stressed_amenity_is_kept_when_the_card_is_full(self):
        """Eight tags at most: the cut never drops the one the visitor asked for."""
        row = _listing(category_title='apartments', total_area=60,
                       structured={'rooms': 2, 'bathrooms': 1, 'floor': 2, 'condition': 'Euro repair',
                                   'furnished': True, 'building_type': 'Brick', 'heating': 'Central',
                                   'internet': True, 'gym': True})
        self.assertNotIn('Gym', views._build_card(row)['tags'])
        self.assertEqual(views._build_card(row, ['gym'])['tags'][0], 'Gym')

    def test_search_cards_follow_the_focus_the_api_sends(self):
        stream = [('results', {'results': [_listing(category_title='apartments',
                                                    structured={'rooms': 2, 'parking': True})],
                               'page': {'page': 1, 'total': 1}, 'focus': ['parking', 'rooms']}),
                  ('done', {'result': {'results': [], 'page': {'page': 1}}})]
        with mock.patch('chat.views._findle_stream', return_value=object()), \
                mock.patch('chat.views._iter_sse', return_value=iter(stream)):
            response = self.client.post('/api/search/stream/', json.dumps({'prompt': 'parkingi bor 2 xonali'}),
                                        content_type='application/json')
            body = b''.join(response.streaming_content).decode()
        results = json.loads(body.split('event: results\ndata: ', 1)[1].split('\n\n', 1)[0])
        self.assertEqual(results['products'][0]['tags'][:3], ['Parking', '2 bd', 'Apartment · Rent'])

    def test_a_card_stands_where_the_site_put_it(self):
        """Uzbek listings have no map-graph point: the site's own point puts an Agent answer's listings on the map."""
        exact = views._build_card(_listing(region='Tashkent', geo=None,
                                           location={'latitude': 41.28, 'longitude': 69.2, 'is_default': False}))
        centre = views._build_card(_listing(region='Tashkent',
                                            location=json.dumps({'latitude': 41.31, 'longitude': 69.27,
                                                                 'is_default': True})))
        graph = views._build_card(_listing(geo={'lat': 37.77, 'lon': -122.43, 'source': 'address'},
                                           location={'latitude': 1, 'longitude': 2}))
        self.assertEqual((exact['lat'], exact['lon'], exact['approximate']), (41.28, 69.2, False))
        self.assertEqual((centre['lat'], centre['approximate']), (41.31, True))
        self.assertEqual((graph['lat'], graph['lon'], graph['approximate']), (37.77, -122.43, False))
        self.assertIsNone(views._build_card(_listing())['lat'])

    def test_alert_cards_carry_the_same_tags(self):
        user = User.objects.create_user('vali', password='pass-1234-word')
        self.client.force_login(user)
        body = {'items': [{'id': 1, 'alert_id': 2, 'matched_at': '2026-11-26T10:00:00Z', 'seen_at': None,
                           'listing': _listing(category_title='apartments', structured={'rooms': 2})}]}
        with mock.patch('chat.alerts.requests.request', return_value=_Response(200, body)):
            data = self.client.get('/api/alerts/notifications/', {'alert_id': 2}).json()
        self.assertEqual(data['items'][0]['card']['tags'][:2], ['Apartment · Rent', '2 bd'])


class PlaceChoiceRedirectTests(TestCase):
    """/search found several places for a name ("boburdan ijara"): the Agent tab gets them as buttons."""

    def test_place_options_pass_with_only_the_fields_the_page_uses(self):
        raw = {
            'to': 'chat', 'auto': True, 'reason': 'place_choice', 'query': "Toshkent do'stlikdan ijara",
            'options_text': "«Do'stlik» nomli bir nechta joy bor. Qaysi birini nazarda tutyapsiz?",
            'options': [
                {'id': 'metro:0', 'title': "Do'stlik — metro bekati", 'detail': "Yashnabad, Tashkent · atrofida 30 ta e'lon",
                 'listings': 30, 'kinds': ['metro'], 'names': ["Do'stlik"],
                 'zone': {'kind': 'metro', 'name': "Do'stlik", 'region': 'Tashkent', 'district': 'Yashnabad',
                          'lat': 41.33, 'lon': 69.31, 'key': 'uz:station:1', 'secret': 'x'}},
                {'id': 'broken', 'zone': {'name': 'no kind'}},
                'not a dict',
            ],
        }
        redirect = views._build_redirect(raw)
        self.assertEqual(redirect['reason'], 'place_choice')
        self.assertEqual(redirect['options_text'], raw['options_text'])
        self.assertEqual(len(redirect['options']), 1)
        option = redirect['options'][0]
        self.assertEqual(option['title'], "Do'stlik — metro bekati")
        self.assertEqual(option['zone'], {'kind': 'metro', 'name': "Do'stlik", 'region': 'Tashkent',
                                          'district': 'Yashnabad', 'lat': 41.33, 'lon': 69.31, 'key': 'uz:station:1'})

    def test_a_plain_redirect_has_no_options(self):
        redirect = views._build_redirect({'to': 'chat', 'auto': True, 'reason': 'question', 'query': 'qancha?'})
        self.assertEqual((redirect['options'], redirect['options_text']), ([], ''))
