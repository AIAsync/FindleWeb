"""Browser notifications for alerts (Web Push).

Owner, 2026-12-01: "Alertsda yangi data kelsa browserning bildirishnomasi sifatida ham kelsin" — new listings for
an alert also arrive as a browser notification, with Findle closed too.

A browser that turns notifications on subscribes with its vendor's push service (PushManager, static/js/push.js)
and the subscription is kept here (PushSubscription). Which alerts notify is the user's choice (AlertPush): all of
them, none, or the ones switched on one by one. The `send_alert_pushes` command (cron, every minute) asks the alerts
API for each such user's new unread matches and pushes one notification per alert; the service worker (/sw.js)
shows it and opens the alert when it is clicked. A listing already seen on the site is not pushed.
"""

import base64
import json
import logging
from collections import OrderedDict
from functools import lru_cache

from django.conf import settings
from django.contrib.auth.models import User
from django.contrib.staticfiles import finders
from django.http import Http404, HttpResponse, JsonResponse
from django.templatetags.static import static
from django.utils import timezone, translation
from django.utils.translation import gettext as _
from django.utils.translation import ngettext
from django.views.decorators.http import require_http_methods

from .alerts import _api, _body, _language, _login_required_json
from .models import AlertPush, PushSubscription
from .views import _build_card

logger = logging.getLogger(__name__)

MODES = ('all', 'none', 'manual')
MAX_ENDPOINT = 2000
MAX_KEY = 255
# One run looks at this many of a user's newest unread matches: far more than a minute brings
BATCH = 50
# A subscription the push service keeps refusing (other than "gone") is dropped after this many failures in a row
MAX_FAILURES = 10
# A device that is off gets the notification within six hours, or never
PUSH_TTL = 6 * 3600


# ── VAPID ─────────────────────────────────────────────────────────────────────

@lru_cache(maxsize=1)
def _vapid():
    """(the key that signs pushes, the browser's applicationServerKey) or None when the server has no key."""
    key = settings.WEBPUSH_VAPID_PRIVATE_KEY
    if not key:
        return None
    from cryptography.hazmat.primitives import serialization
    from py_vapid import Vapid01

    vapid = Vapid01.from_string(private_key=key)
    point = vapid.public_key.public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
    return vapid, base64.urlsafe_b64encode(point).rstrip(b'=').decode('ascii')


# ── The user's choice ─────────────────────────────────────────────────────────

def _settings(user):
    push, _created = AlertPush.objects.get_or_create(user=user)
    return push


def _state(push):
    return {'mode': push.mode, 'enabled_alerts': sorted({int(value) for value in push.enabled_alerts or []})}


def set_mode(push, mode):
    """All alerts, none, or one by one. Coming back from "none" the start is set again, so nothing missed meanwhile
    is pushed late."""
    if push.mode == 'none' and mode != 'none':
        push.last_match_id = None
    push.mode = mode
    push.save(update_fields=['mode', 'last_match_id', 'updated_at'])


def set_alert(user, push, alert_id, enabled):
    """
    One alert's notifications on or off. Under "all" or "none" this becomes a choice of its own: the other alerts
    keep what they had (all on, or all off) and the mode turns "manual". False when the alerts API is unreachable.
    """
    alert_id = int(alert_id)
    ids = {int(value) for value in push.enabled_alerts or []}
    if push.mode == 'all':
        if enabled:
            return True
        body, status = _api('GET', '/alerts', user)
        if status != 200 or not isinstance(body, dict):
            return False
        ids = {int(alert['id']) for alert in body.get('alerts') or [] if isinstance(alert, dict) and alert.get('id')}
        push.mode = 'manual'
    elif push.mode == 'none':
        if not enabled:
            return True
        ids = set()
        push.mode = 'manual'
        push.last_match_id = None
    if enabled:
        ids.add(alert_id)
    else:
        ids.discard(alert_id)
    push.enabled_alerts = sorted(ids)
    push.save(update_fields=['mode', 'enabled_alerts', 'last_match_id', 'updated_at'])
    return True


def forget_alert(user, alert_id):
    """A deleted alert leaves the "manual" list."""
    push = AlertPush.objects.filter(user=user).first()
    if push and int(alert_id) in {int(value) for value in push.enabled_alerts or []}:
        push.enabled_alerts = [value for value in push.enabled_alerts if int(value) != int(alert_id)]
        push.save(update_fields=['enabled_alerts', 'updated_at'])


def alert_flags(user, alerts):
    """The alerts list's own "push" flag on each alert, and the mode (chat/alerts.py: the Alerts tab draws them)."""
    push = AlertPush.objects.filter(user=user).first() or AlertPush(user=user)     # not saved: the start ("all")
    for alert in alerts:
        if isinstance(alert, dict) and alert.get('id') is not None:
            alert['push'] = push.enabled(alert['id'])
    return push.mode


def _start(user, push):
    """Turning notifications on: only matches after the newest one now are pushed."""
    if push.last_match_id is not None:
        return
    body, status = _api('GET', '/alerts/notifications', user, params={'limit': 1})
    if status == 200 and isinstance(body, dict):
        items = [item for item in body.get('items') or [] if isinstance(item, dict) and item.get('id')]
        push.last_match_id = max((int(item['id']) for item in items), default=0)
        push.save(update_fields=['last_match_id', 'updated_at'])


# ── API for the page (static/js/push.js) ──────────────────────────────────────

@_login_required_json
@require_http_methods(['GET'])
def push_config_api(request):
    """The browser's applicationServerKey and the user's choice; `available` is false while the server has no key."""
    vapid = _vapid()
    push = _settings(request.user)
    return JsonResponse({'status': 'success', 'available': vapid is not None, 'public_key': vapid[1] if vapid else '',
                         'devices': request.user.push_subscriptions.count(), **_state(push)})


@_login_required_json
@require_http_methods(['POST', 'DELETE'])
def push_subscription_api(request):
    """POST: this browser's subscription (PushSubscription.toJSON()). DELETE: forget it."""
    data = _body(request) or {}
    endpoint = str(data.get('endpoint') or '').strip()
    if not endpoint.startswith('https://') or len(endpoint) > MAX_ENDPOINT:
        return JsonResponse({'status': 'error', 'message': _('Invalid request.')}, status=400)
    if request.method == 'DELETE':
        PushSubscription.objects.filter(user=request.user, endpoint=endpoint).delete()
        return JsonResponse({'status': 'success'})
    keys = data.get('keys') if isinstance(data.get('keys'), dict) else {}
    p256dh = str(keys.get('p256dh') or '').strip()
    auth = str(keys.get('auth') or '').strip()
    if not p256dh or not auth or len(p256dh) > MAX_KEY or len(auth) > MAX_KEY:
        return JsonResponse({'status': 'error', 'message': _('Invalid request.')}, status=400)
    # A browser that another account used before now belongs to this one
    PushSubscription.objects.update_or_create(endpoint=endpoint, defaults={
        'user': request.user, 'p256dh': p256dh, 'auth': auth, 'language': _language(), 'failures': 0})
    push = _settings(request.user)
    _start(request.user, push)
    return JsonResponse({'status': 'success', **_state(push)})


@_login_required_json
@require_http_methods(['POST'])
def push_mode_api(request):
    """Settings: notifications for all alerts, none, or the ones switched on one by one."""
    mode = (_body(request) or {}).get('mode')
    if mode not in MODES:
        return JsonResponse({'status': 'error', 'message': _('Invalid request.')}, status=400)
    push = _settings(request.user)
    set_mode(push, mode)
    return JsonResponse({'status': 'success', **_state(push)})


@_login_required_json
@require_http_methods(['POST'])
def push_alert_api(request, alert_id):
    """One alert's switch (the alert's page and the new-alert form)."""
    enabled = (_body(request) or {}).get('enabled')
    if not isinstance(enabled, bool):
        return JsonResponse({'status': 'error', 'message': _('Invalid request.')}, status=400)
    push = _settings(request.user)
    if not set_alert(request.user, push, alert_id, enabled):
        return JsonResponse({'status': 'error', 'message': _('Alerts are unavailable right now. Try again later.')},
                            status=502)
    return JsonResponse({'status': 'success', **_state(push)})


@_login_required_json
@require_http_methods(['POST'])
def push_test_api(request):
    """Settings' "send a test": one notification to each of the user's browsers, now."""
    vapid = _vapid()
    if vapid is None:
        return JsonResponse({'status': 'error', 'message': _('Browser notifications are not set up on the server yet.')},
                            status=503)
    sent = 0
    for subscription in list(request.user.push_subscriptions.all()):
        with translation.override(subscription.language):
            payload = {'title': 'Findle', 'body': _('Notifications work: new listings for your alerts will arrive like this.'),
                       'url': '/', 'tag': 'findle-test', 'icon': _icon()}
        sent += _send(subscription, payload, vapid)
    if not sent:
        return JsonResponse({'status': 'error',
                             'message': _('No browser of yours has notifications on. Turn them on first.')}, status=400)
    return JsonResponse({'status': 'success', 'sent': sent})


def service_worker(request):
    """/sw.js from the site's root: a worker's scope is its own folder, and one under /static/ would not see the site."""
    path = finders.find('js/push-sw.js')
    if not path:
        raise Http404
    with open(path, encoding='utf-8') as file:
        response = HttpResponse(file.read(), content_type='application/javascript; charset=utf-8')
    response['Cache-Control'] = 'no-cache'
    return response


# ── Sending (the send_alert_pushes command) ───────────────────────────────────

def _icon():
    try:
        return static('images/findle-logo-new.png')
    except ValueError:      # no staticfiles manifest (tests, a checkout before collectstatic): the plain path
        return '/' + settings.STATIC_URL.strip('/') + '/images/findle-logo-new.png'


def _send(subscription, payload, vapid):
    """One push; 1 when the push service took it. A subscription it says is gone (404, 410) is deleted."""
    from pywebpush import WebPushException, webpush

    try:
        webpush(subscription_info={'endpoint': subscription.endpoint,
                                   'keys': {'p256dh': subscription.p256dh, 'auth': subscription.auth}},
                data=json.dumps(payload, ensure_ascii=False), vapid_private_key=vapid[0],
                vapid_claims={'sub': settings.WEBPUSH_VAPID_SUBJECT}, ttl=PUSH_TTL, timeout=10)
    except WebPushException as exc:
        status = getattr(getattr(exc, 'response', None), 'status_code', None)
        if status in (404, 410):
            subscription.delete()
            return 0
        subscription.failures += 1
        if subscription.failures >= MAX_FAILURES:
            subscription.delete()
        else:
            subscription.save(update_fields=['failures'])
        logger.warning('alert push %s refused: %s', subscription.pk, status or exc)
        return 0
    except Exception as exc:  # noqa: BLE001 — the network: the next run tries again with the next matches
        logger.warning('alert push %s failed: %s', subscription.pk, exc)
        return 0
    subscription.failures = 0
    subscription.last_push_at = timezone.now()
    subscription.save(update_fields=['failures', 'last_push_at'])
    return 1


def _price(card):
    price = card.get('price')
    if not price:
        return ''
    try:
        amount = f"{int(float(price)):,}".replace(',', ' ')
    except (TypeError, ValueError):
        return ''
    return f"{amount} {card.get('currency') or ''}".strip()


def _payload(alert_id, name, items, language):
    """One alert's new listings in one notification: the alert's name, the newest listing in a line, how many more."""
    with translation.override(language):
        card = _build_card(items[0]['listing'])
        bits = [str(tag) for tag in (card.get('tags') or [])[:3] if tag]
        price = _price(card)
        if price:
            bits.append(price)
        summary = ' · '.join(bits) or str(card.get('title') or '')
        if len(items) == 1:
            body = _('New listing: %(summary)s') % {'summary': summary}
        else:
            body = ngettext('%(count)d new listing. The newest: %(summary)s',
                            '%(count)d new listings. The newest: %(summary)s', len(items)) % {
                'count': len(items), 'summary': summary}
        return {'title': name or 'Findle', 'body': body, 'url': f'/?alert={int(alert_id)}',
                'tag': f'findle-alert-{int(alert_id)}', 'icon': _icon(), 'alertId': int(alert_id)}


def _alert_names(user):
    body, status = _api('GET', '/alerts', user)
    if status != 200 or not isinstance(body, dict):
        return {}
    return {int(alert['id']): (alert.get('name') or alert.get('query') or '')
            for alert in body.get('alerts') or [] if isinstance(alert, dict) and alert.get('id')}


def _send_user(user, push, vapid):
    body, status = _api('GET', '/alerts/notifications', user, params={'unseen': 'true', 'limit': BATCH})
    if status != 200 or not isinstance(body, dict):
        return 0
    items = [item for item in body.get('items') or []
             if isinstance(item, dict) and item.get('id') and isinstance(item.get('listing'), dict)]
    newest = max((int(item['id']) for item in items), default=0)
    if push.last_match_id is None:
        # The start was not set when notifications were turned on (the API was down): set it, push nothing
        push.last_match_id = newest
        push.save(update_fields=['last_match_id', 'updated_at'])
        return 0
    fresh = [item for item in items if int(item['id']) > push.last_match_id]
    if not fresh:
        return 0
    # Moved on before sending: a run that breaks halfway must not send the same listings twice
    push.last_match_id = max(push.last_match_id, newest)
    push.save(update_fields=['last_match_id', 'updated_at'])
    chosen = [item for item in fresh if push.enabled(item.get('alert_id') or 0)]
    if not chosen:
        return 0
    by_alert = OrderedDict()
    for item in chosen:                                   # newest first, as the API gives them
        by_alert.setdefault(int(item['alert_id']), []).append(item)
    names = _alert_names(user)
    sent = 0
    for subscription in list(user.push_subscriptions.all()):
        for alert_id, alert_items in by_alert.items():
            if subscription.pk is None:                   # deleted as gone during this run
                break
            sent += _send(subscription, _payload(alert_id, names.get(alert_id), alert_items, subscription.language),
                          vapid)
    return sent


def send_pending():
    """One cron run: each user with a subscribed browser gets the new matches of the alerts they chose."""
    vapid = _vapid()
    if vapid is None:
        return 0
    sent = 0
    for user in User.objects.filter(push_subscriptions__isnull=False).distinct():
        push = _settings(user)
        if push.mode == 'none':
            continue
        try:
            sent += _send_user(user, push, vapid)
        except Exception:  # noqa: BLE001 — one user's broken data must not stop the others'
            logger.exception('alert push for user %s failed', user.pk)
    return sent
