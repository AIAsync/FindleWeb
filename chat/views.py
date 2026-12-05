import codecs
import json
import re
from django.shortcuts import render, get_object_or_404
from django.http import JsonResponse, StreamingHttpResponse
from django.contrib.auth.decorators import login_required
from django.utils.translation import get_language, gettext
from django.views.decorators.csrf import ensure_csrf_cookie
from django.views.decorators.gzip import gzip_page
from .card_tags import card_tags
from .models import Conversation, Message
from .region import DEFAULT_REGION, is_us_region
import os
from dotenv import load_dotenv
import requests

load_dotenv()

# Findle backend API (search / chat / deep research)
FINDLE_API_BASE = os.getenv('FINDLE_API_BASE', 'http://api.findle.uz:8001').rstrip('/')

SEARCH_TIMEOUT = 25
CHAT_TIMEOUT = 60
DEEP_RESEARCH_TIMEOUT = 180
MEMORY_TIMEOUT = 10
MAX_SELECTED_PRODUCTS = 4
INTENT_TIMEOUT = 5

# Cards per Search-tab page. The API caps per_page at 50.
SEARCH_PER_PAGE = 24

# /chat keeps no state — the client replays the transcript, capped by the API at 40 turns.
MAX_HISTORY = 40

# The API keeps the last 10 messages per session_id and drops a session after an
# hour idle, so this is conversation context, not an archive.
SESSION_ID_MAX = 64
_SESSION_ID_OK = re.compile(r'^[A-Za-z0-9_.:-]+$')


def _clean_session_id(value):
    """Session ids go into a URL path, so keep them to an opaque, printable token."""
    value = (value or '').strip()
    if not value or len(value) > SESSION_ID_MAX or not _SESSION_ID_OK.match(value):
        return ''
    return value


# The API answers in the language of the query itself; when the query carries no language
# ("SoMa 2"), it falls back to the interface language sent here.
_LANGUAGE_AWARE = ('/search', '/search/stream', '/chat', '/deep-research', '/deep-research/stream')


def _with_language(path, payload):
    """The interface language for search, chat and research calls. The place comes only from the query."""
    if isinstance(payload, dict) and path in _LANGUAGE_AWARE and 'language' not in payload:
        code = (get_language() or '')[:2]
        if code in ('uz', 'ru', 'en'):
            return {**payload, 'language': code}
    return payload


def _findle_post(path, payload, timeout):
    """POST to the Findle API. Returns parsed JSON or None on any failure."""
    url = f"{FINDLE_API_BASE}{path}"
    try:
        res = requests.post(
            url,
            json=_with_language(path, payload),
            headers={'accept': 'application/json', 'Content-Type': 'application/json'},
            timeout=timeout,
        )
    except Exception as e:
        print(f"[findle-api] request to {url} failed: {e}")
        return None

    if res.status_code != 200:
        print(f"[findle-api] {url} returned HTTP {res.status_code}: {res.text[:300]}")
        return None

    try:
        return res.json()
    except ValueError as e:
        print(f"[findle-api] {url} returned non-JSON body: {e}")
        return None


def _findle_get(path, timeout, params=None):
    """GET from the Findle API. Returns (parsed JSON or None, HTTP status; 0 when unreachable)."""
    url = f"{FINDLE_API_BASE}{path}"
    try:
        res = requests.get(url, params=params, headers={'accept': 'application/json'}, timeout=timeout)
    except Exception as e:
        print(f"[findle-api] GET {url} failed: {e}")
        return None, 0
    if res.status_code != 200:
        if res.status_code != 404:
            print(f"[findle-api] GET {url} returned HTTP {res.status_code}: {res.text[:200]}")
        return None, res.status_code
    try:
        return res.json(), 200
    except ValueError as e:
        print(f"[findle-api] GET {url} returned non-JSON body: {e}")
        return None, 502


def _findle_delete(path, timeout):
    """DELETE against the Findle API. Returns (ok, status_code)."""
    url = f"{FINDLE_API_BASE}{path}"
    try:
        res = requests.delete(url, headers={'accept': 'application/json'}, timeout=timeout)
    except Exception as e:
        print(f"[findle-api] DELETE {url} failed: {e}")
        return False, 0
    if res.status_code not in (200, 204, 404):
        print(f"[findle-api] DELETE {url} returned HTTP {res.status_code}: {res.text[:200]}")
    return res.status_code in (200, 204), res.status_code


def _findle_stream(path, payload, timeout):
    """Open an SSE stream on the Findle API.

    Returns the live response, or None when the endpoint is missing or refuses —
    callers fall back to the blocking endpoint in that case.
    """
    url = f"{FINDLE_API_BASE}{path}"
    try:
        res = requests.post(
            url,
            json=_with_language(path, payload),
            stream=True,
            headers={'accept': 'text/event-stream', 'Content-Type': 'application/json'},
            timeout=timeout,
        )
    except Exception as e:
        print(f"[findle-api] stream {url} failed: {e}")
        return None

    if res.status_code != 200:
        # 404 is the expected answer from an API build without the stream routes.
        print(f"[findle-api] stream {url} returned HTTP {res.status_code}")
        res.close()
        return None
    return res


def _iter_sse(response):
    """Yield (event, data) pairs from an SSE response, as each frame arrives.

    Frames are `event: <name>\\ndata: <json>\\n\\n`; a frame may carry several
    data lines, which the spec says to join with newlines.

    Reading this by hand rather than with requests' helpers, because both of the
    obvious ones defeat streaming: iter_lines() blocks until its 512-byte chunk
    is full, and iter_content(chunk_size=None) bottoms out in urllib3's
    read(amt=None), which reads to EOF. Either way every frame lands in one
    batch when the connection closes. read1() returns whatever one socket read
    produced, which is exactly a frame boundary in practice; iter_content(1) is
    the fallback for urllib3 builds without it. Decoding is incremental because
    a UTF-8 character can straddle two reads.
    """
    decoder = codecs.getincrementaldecoder('utf-8')(errors='replace')
    buffer = ''
    event, data_lines = '', []

    raw = getattr(response, 'raw', None)
    if raw is not None and hasattr(raw, 'read1'):
        def chunks():
            while True:
                block = raw.read1(8192)
                if not block:
                    return
                yield block
    else:
        def chunks():
            return response.iter_content(chunk_size=1)

    def flush_frame():
        if not data_lines:
            return None
        body = '\n'.join(data_lines)
        try:
            return event or 'message', json.loads(body)
        except ValueError:
            return event or 'message', {'raw': body}

    try:
        for chunk in chunks():
            if not chunk:
                continue
            buffer += decoder.decode(chunk)
            while '\n' in buffer:
                line, buffer = buffer.split('\n', 1)
                line = line.rstrip('\r')
                if line == '':
                    frame = flush_frame()
                    if frame:
                        yield frame
                    event, data_lines = '', []
                elif line.startswith(':'):
                    continue  # keep-alive comment
                elif line.startswith('event:'):
                    event = line[6:].strip()
                elif line.startswith('data:'):
                    data_lines.append(line[5:].lstrip())
        frame = flush_frame()  # a final frame with no trailing blank line
        if frame:
            yield frame
    finally:
        response.close()


def _sse(event, payload):
    """Encode one frame for the browser."""
    return f"event: {event}\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n"


def _unwrap(body, key):
    """Take the payload out of its envelope.

    The stream wraps several frames one level deep — `assist` arrives as
    {"assist": {...}}, `done` as {"result": {...}}, a research `step` as
    {"index": n, "step": {...}} — while the docs describe the inner object.
    Accepts either form so a change on the API side does not break this.
    """
    if isinstance(body, dict):
        inner = body.get(key)
        if isinstance(inner, dict):
            return inner
        return body
    return {}


def _to_float(value):
    if value is None or value == '':
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


# US listings (San Francisco, "Chicago, IL") come from FindleBot: US units and the sites' own names.
_SQFT_PER_M2 = 10.7639
_SITE_LABELS = {
    'craigslist_rent': 'Craigslist', 'craigslist_sublet': 'Craigslist', 'zillow_rentals': 'Zillow',
    'padmapper': 'PadMapper', 'padmapper_us': 'PadMapper', 'craigslist_us': 'Craigslist',
    'zumper': 'Zumper', 'zumper_buildings': 'Zumper',
    'apartmentadvisor': 'ApartmentAdvisor', 'homefinder': 'HomeFinder', 'rentsfnow': 'RentSFNow',
    'avalon': 'AvalonBay', 'vanguard': 'Vanguard Properties', 'coldwell': 'Coldwell Banker', 'udr': 'UDR',
    'corcoran_icon': 'Corcoran', 'olx': 'OLX', 'birbir': 'Birbir',
    # Uzbekistan sites (FindleBot config/sites/*_uz.yaml) and Telegram channels (FindleAI names them 'telegram')
    'olx_uz': 'OLX', 'uybor_uz': 'Uybor', 'joymee_uz': 'Joymee', 'birbir_uz': 'Birbir', 'realt24_uz': 'Realt24',
    'turar_uz': 'Turar', 'mybooking_uz': 'MyBooking', 'realting_uz': 'Realting', 'highlife_uz': 'High Life',
    'hurma_uz': 'Hurma',
    'telegram': 'Telegram',
    'rentable': 'Rentable', 'dahlia': 'DAHLIA (SF affordable housing)',
    # San Francisco property managers whose listings are on AppFolio
    'appfolio_amore': 'Amore Real Estate', 'appfolio_apg': 'APG', 'appfolio_ggproperties': 'Golden Gate Properties',
    'appfolio_housingguild': 'The Housing Guild', 'appfolio_luminor': 'Luminor Real Estate',
    'appfolio_vesta': 'Vesta Asset Management', 'appfolio_amsi': 'AMSI', 'appfolio_hampshire': 'Hampshire',
    'appfolio_improperties': 'IM Properties', 'appfolio_twobliving': '2B Living', 'appfolio_towerrents': 'Tower Rents',
    'appfolio_twosevenseven': 'Two Seven Seven', 'appfolio_jimenez': 'Jimenez & Associates',
    'appfolio_gaetani': 'Gaetani Real Estate',
    # ... and on Buildium
    'buildium_skybox': 'Skybox Realty',
}

# The source's small logo before its name on the card: Uzbekistan sites and Telegram. A site's logo is its own
# favicon kept in static/images/sites/ (style.css .sr-site-logo--<site>), so a results page asks no other site
# for it; Telegram's is the Font Awesome brand icon the page already loads.
_SITE_LOGOS = frozenset({'olx_uz', 'uybor_uz', 'joymee_uz', 'birbir_uz', 'realt24_uz', 'realting_uz', 'mybooking_uz',
                         'turar_uz', 'highlife_uz', 'hurma_uz', 'telegram'})


def _advertiser(res):
    """
    Who posted the listing (FindleAI service/advertisers.py): the badge next to the card's price, its label and
    why it is believed (the tooltip). Owner, broker (makler), realtor or agency; none when nothing tells.
    """
    code = res.get('advertiser')
    if not code and res.get('realtor_is') is False:
        code = 'owner'
    labels = {'owner': gettext('From owner'), 'broker': gettext('Broker'), 'realtor': gettext('Realtor'),
              'agent': gettext('Agent')}
    if code not in labels:
        return {'advertiser': '', 'advertiser_label': '', 'advertiser_note': ''}
    by, count = res.get('advertiser_by'), res.get('advertiser_count')
    if by == 'text':
        note = gettext('Said in the listing')
    elif by == 'site':
        note = gettext('Marked on the site')
    elif by == 'phone' and count:
        note = gettext('This phone number is in %(count)s listings') % {'count': count}
    elif by == 'telegram' and count:
        note = gettext('This Telegram contact is in %(count)s listings') % {'count': count}
    elif by == 'profile' and count:
        note = gettext('This site profile has %(count)s listings') % {'count': count}
    else:
        note = ''
    return {'advertiser': code, 'advertiser_label': str(labels[code]), 'advertiser_note': str(note)}


def _build_title(res):
    """Rows carry their own title; describe the listing from its fields when they don't."""
    if res.get('title'):
        return res['title']

    structured = res.get('structured') or {}
    if is_us_region(res.get('region')):
        rooms = structured.get('rooms')
        kind = 'Studio' if rooms == 0 else (f"{rooms} bd apartment" if rooms else 'Apartment')
        place = res.get('address') or res.get('district') or res.get('region') or ''
        return f"{kind} · {place}" if place else kind
    parts = []
    if res.get('property_type'):
        parts.append(res['property_type'])
    if structured.get('rooms'):
        parts.append(f"{structured['rooms']}-xonali")
    if res.get('total_area'):
        parts.append(f"{res['total_area']} m²")
    if res.get('address'):
        parts.append(res['address'])
    elif res.get('landmark'):
        parts.append(res['landmark'])
    elif res.get('district'):
        parts.append(res['district'])

    return ' '.join(str(p) for p in parts) if parts else str(res.get('product_id', ''))


def _build_card(res, focus=()):
    """Map one result row (/search or a /chat search tool call) to the card schema the UI renders.

    `focus`: the fields the query stressed, most stressed first (FindleAI `focus`); the card's tags lead with them.
    """
    structured = res.get('structured') or {}

    district = res.get('district') or ''
    region = res.get('region') or ''
    location = ', '.join(p for p in (district, region) if p)
    us = is_us_region(region)
    area = _to_float(res.get('total_area'))
    site_name = res.get('site_name') or ''

    return {
        'product_id': str(res.get('product_id') or ''),
        # The card shows `tags`, not the title: a source's title is often a post's first line or a code.
        # The title stays for the @ list, the map and image alt text.
        'title': _build_title(res),
        'tags': card_tags(res, focus),
        'image_url': res.get('image_url') or None,
        'product_url': res.get('product_url') or None,
        'site_name': res.get('site_name') or '',
        'who_by': location or res.get('site_name') or '',
        'price': _to_float(res.get('price')),
        'old_price': None,
        'currency': res.get('currency') or '',
        'rating': None,
        'district': district,
        'region': region,
        'address': res.get('address') or '',
        'landmark': res.get('landmark') or '',
        'property_type': res.get('property_type') or '',
        'transaction_type': res.get('transaction_type') or '',
        'total_area': res.get('total_area'),
        # US listings: square feet, bedrooms and baths, monthly rent
        'units': 'us' if us else 'metric',
        'area_sqft': round(area * _SQFT_PER_M2) if us and area else None,
        'bathrooms': structured.get('bathrooms'),
        'monthly': res.get('transaction_type') == 'Rent' and (structured.get('rent_period') or 'monthly') == 'monthly',
        'site_label': _SITE_LABELS.get(site_name, site_name),
        'site_logo': site_name if site_name in _SITE_LOGOS else '',
        **_advertiser(res),
        'rooms': structured.get('rooms'),
        'floor': structured.get('floor'),
        'total_floors': structured.get('total_floors'),
        'listed_at': res.get('listed_at') or '',
        **_card_geo(res),
    }


def _card_geo(res):
    """Where the listing is on the map: point, neighborhood, nearest metro and the measured distances."""
    geo = res.get('geo') if isinstance(res.get('geo'), dict) else {}
    metro = (geo.get('transit') or {}).get('metro') if isinstance(geo.get('transit'), dict) else None
    lat, lon, approximate = _card_point(res, geo)
    return {
        'lat': lat,
        'lon': lon,
        'approximate': approximate,
        'neighborhood': geo.get('neighborhood') or '',
        'metro': _station_text(metro) if isinstance(metro, dict) else '',
        'metro_m': metro.get('distance_m') if isinstance(metro, dict) else None,
        'geo_match': [
            {'name': m.get('name') or '', 'distance_m': m.get('distance_m'), 'walk_min': m.get('walk_min'),
             'kind': m.get('kind') or ''}
            for m in (res.get('geo_match') or []) if isinstance(m, dict)
        ],
    }


# Sources of a map-graph point that stand on the listing's own address; any other is a landmark or district centre
_EXACT_GEO = ('site', 'address', 'interpolated', 'intersection')


def _card_point(res, geo):
    """(lat, lon, approximate), as FindleAI /geo/search places a listing: the map graph's point (San Francisco),
    otherwise the point the site gave (`location`; `is_default` — the site put the city centre). An Agent answer's
    listings go on the map from their cards ("Open in map"), Uzbek ones too."""
    lat, lon = _to_float(geo.get('lat')), _to_float(geo.get('lon'))
    if lat is not None and lon is not None:
        return lat, lon, geo.get('source') not in _EXACT_GEO
    site = res.get('location')
    if isinstance(site, str):
        try:
            site = json.loads(site)
        except ValueError:
            site = None
    if isinstance(site, dict):
        lat, lon = _to_float(site.get('latitude')), _to_float(site.get('longitude'))
        if lat is not None and lon is not None:
            return lat, lon, bool(site.get('is_default'))
    return None, None, False


_MODE_LABELS = {'bart': 'BART', 'muni_metro': 'Muni Metro', 'caltrain': 'Caltrain'}


def _station_text(item):
    modes = item.get('modes') or [item.get('mode') or '']
    labels = [_MODE_LABELS[m] for m in modes if m in _MODE_LABELS]
    return f"{item.get('name') or ''} ({' / '.join(labels)})" if labels else (item.get('name') or '')


def _build_cards(results, focus=()):
    """Turn result rows into ordered cards. Every card field already lives on the row."""
    focus = _focus(focus)
    return [_build_card(r, focus) for r in (results or []) if isinstance(r, dict)]


def _focus(value):
    """FindleAI `focus`: the query's fields, most stressed first. Anything else reads as no focus."""
    return tuple(name for name in value if isinstance(name, str))[:20] if isinstance(value, list) else ()


def _build_page(page):
    """Normalize the API's page block — the Search tab's pager reads has_next/has_prev from it."""
    page = page or {}
    return {
        'page': page.get('page') or 1,
        'per_page': page.get('per_page') or SEARCH_PER_PAGE,
        'total': page.get('total') or 0,
        # How many of `total` the pager can actually open — the listings across all pages.
        'pageable': page.get('pageable') or 0,
        'pages': page.get('pages') or 0,
        'has_next': bool(page.get('has_next')),
        'has_prev': bool(page.get('has_prev')),
        'search_id': page.get('search_id') or '',
        'cached': bool(page.get('cached')),
    }


def _build_sources(cards, total_count, retrieval=None):
    """Counts for the result header. The API's retrieval report wins; cards are the fallback."""
    retrieval = retrieval or {}
    districts = {c['district'] for c in cards if c.get('district')}

    return {
        'sites_count': retrieval.get('sites_checked') or len({c['site_name'] for c in cards if c.get('site_name')}),
        'stores_count': len(districts),
        # The retrieval pool: everything the filter and vector stages went through
        # on the way to the ranked list. `checked` counts only what those stages
        # kept, which on a plain filter search is the result list itself — the
        # vector stage is the one that says how wide the search actually looked.
        'pages_count': max(retrieval.get('vector_scanned') or 0,
                           retrieval.get('filter_matched') or 0,
                           retrieval.get('checked') or 0),
        'products_count': len(cards),
        'total_count': total_count if total_count is not None else len(cards),
    }


def _chat_listings(chat, prompt, selected=False):
    """The listings an answer stands on, so the Agent tab can cite them and Search can show them.

    `statistics` and `compare` answer with numbers and no rows, and the `search` tool returns a
    short unpaged slice — so whenever a tool touched the data, re-run its resolved query through
    /search to get a full, pageable list. Small talk runs no tool and gets no listings.

    `selected`: a reply about listings the user picked (@). The answer stands on those listings
    alone, and nothing is searched again — the Search tab keeps the list they were picked from.

    Returns (rows, page, the query searched, the query's focus for the card tags).
    """
    tool_calls = [c for c in (chat.get('tool_calls') or []) if isinstance(c, dict) and c.get('ok')]
    if not tool_calls:
        return [], None, '', ()

    # Separate searches and hand-picked listings have no single query to re-run.
    if selected or any((c.get('arguments') or {}).get('queries') or c.get('name') == 'listings' for c in tool_calls):
        return chat.get('results') or [], None, '', ()

    query = prompt
    for call in tool_calls:
        resolved = (call.get('arguments') or {}).get('query')
        if isinstance(resolved, str) and resolved.strip():
            query = resolved.strip()
            break

    companion = _findle_post(
        '/search',
        {'query': query[:2000], 'assist': 'off', 'route': 'search', 'per_page': SEARCH_PER_PAGE},
        SEARCH_TIMEOUT,
    ) or {}

    # `query` is the text the model wrote for its tool, which the Search input shows.
    if companion.get('results'):
        return companion['results'], _build_page(companion.get('page')), query, companion.get('focus')
    return chat.get('results') or [], None, query, ()


def _build_citations(raw_sources):
    """Normalize the `sources` list that backs the [1], [2] markers in an answer.

    The marker number is `ref`, not the position, because the API drops any
    marker it could not ground (it records that in meta.dropped) — so the list
    can legitimately run 1, 2, 4. Telegram listings have no public page and
    come back with `url: null`; those stay in the list and the UI reveals the
    card instead of opening a link.
    """
    citations = []
    for i, src in enumerate(raw_sources or []):
        if not isinstance(src, dict):
            continue
        try:
            ref = int(src.get('ref'))
        except (TypeError, ValueError):
            ref = i + 1
        citations.append({
            'ref': ref,
            'product_id': str(src.get('product_id') or ''),
            'title': src.get('title') or '',
            'url': src.get('url') or None,
            'price': _to_float(src.get('price')),
            'currency': src.get('currency') or '',
            'site_name': src.get('site_name') or '',
            'district': src.get('district') or '',
        })
    return citations


def _build_tool_calls(raw_calls):
    """Normalize /chat's `tool_calls` down to what the "Thoughts for" panel shows —
    which tool ran, who picked it (rule or llm) and how many listings it turned up,
    not its raw arguments/data."""
    calls = []
    for c in raw_calls or []:
        if not isinstance(c, dict) or not c.get('name'):
            continue
        calls.append({
            'name': c.get('name'),
            'total': c.get('total'),
            'ok': c.get('ok', True),
            'source': c.get('source') or '',
        })
    return calls


def _llm_questions(questions, source):
    """Follow-ups are only worth showing when the model wrote them — rule text is canned filler."""
    if source != 'llm':
        return []
    return [q.strip() for q in (questions or []) if isinstance(q, str) and q.strip()]


def _build_assist(assist):
    """The LLM/assist half of a search response — rendered in the Agent tab, never in Search."""
    assist = assist or {}
    return {
        'answer': assist.get('answer') or '',
        'highlights': assist.get('highlights') or [],
        'questions': _llm_questions(assist.get('questions'), assist.get('source')),
        'language': assist.get('language') or '',
        'citations': _build_citations(assist.get('sources')),
    }


@ensure_csrf_cookie
def home(request):
    """Landing page — Google-like centered search. No login required."""
    query = request.GET.get('q', '')
    tab = request.GET.get('tab', '')
    if query or (tab and tab != 'all'):
        return render(request, 'chat/search.html', {'initial_query': query})
    return render(request, 'chat/home.html')


@ensure_csrf_cookie
def search_page(request):
    """Search results page — renders the topbar + tabs layout. No login required."""
    query = request.GET.get('q', '')
    return render(request, 'chat/search.html', {
        'initial_query': query,
    })


def chat_api(request):
    """Search tab — proxies POST /search. Cards feed the Search tab, the assist text feeds Agent."""
    if request.method != 'POST':
        return JsonResponse({'error': 'Invalid request'}, status=400)

    try:
        data = json.loads(request.body)
    except ValueError:
        return JsonResponse({'error': 'Invalid JSON body'}, status=400)

    prompt = (data.get('prompt') or '').strip()
    if not prompt:
        return JsonResponse({'error': 'No prompt provided'}, status=400)

    try:
        page = int(data.get('page') or 1)
    except (TypeError, ValueError):
        page = 1
    page = max(1, page)

    payload = {'query': prompt, 'assist': 'auto', 'page': page, 'per_page': SEARCH_PER_PAGE}
    # Pins the pager to one ranked list, so listings never shift between pages.
    search_id = (data.get('search_id') or '').strip()
    if search_id:
        payload['search_id'] = search_id

    _apply_route(payload, data, ('auto', 'search'))

    api_data = _findle_post('/search', payload, SEARCH_TIMEOUT)
    if api_data is None:
        return JsonResponse({'error': 'Search service is unavailable'}, status=502)

    return JsonResponse(_search_response(api_data, prompt))


def _build_redirect(raw):
    """Normalize the API's `redirect` block — the other tab owns this request.

    /search answers `to: "chat"` for a question and runs nothing; /chat answers
    `to: "search"` for a plain listing request. `auto` true means switch tabs now,
    false means the reply stands and the redirect is only an "open in Search" offer.
    """
    if not isinstance(raw, dict) or raw.get('to') not in ('search', 'chat'):
        return None
    return {
        'to': raw['to'],
        'auto': bool(raw.get('auto')),
        'reason': raw.get('reason') or '',
        'query': raw.get('query') or '',
        'filters': raw.get('filters') if isinstance(raw.get('filters'), dict) else None,
        'notice': raw.get('notice') or '',
        # Place name with several places ("boburdan ijara"): the Agent tab shows them as buttons, the chosen one
        # goes back to /search as filters.place_pick
        'options': _place_options(raw.get('options')),
        'options_text': str(raw.get('options_text') or '')[:300],
    }


_PLACE_ZONE_KEYS = ('kind', 'name', 'region', 'district', 'lat', 'lon', 'key')


def _place_options(raw):
    """The API's place choices, only the fields the page shows and sends back."""
    if not isinstance(raw, list):
        return []
    options = []
    for item in raw[:8]:
        if not isinstance(item, dict) or not isinstance(item.get('zone'), dict):
            continue
        zone = {key: item['zone'][key] for key in _PLACE_ZONE_KEYS if item['zone'].get(key) is not None}
        if not zone.get('kind') or not zone.get('name'):
            continue
        options.append({
            'id': str(item.get('id') or ''),
            'title': str(item.get('title') or zone['name'])[:160],
            'detail': str(item.get('detail') or '')[:160],
            'zone': zone,
        })
    return options


def _apply_route(payload, data, allowed):
    """Carry the client's route override and, after a chat→search hop, the chat's filters."""
    route = data.get('route')
    if route in allowed:
        payload['route'] = route
    filters = data.get('filters')
    if isinstance(filters, dict) and filters:
        payload['filters'] = filters


def _search_response(api_data, prompt):
    """Shape a /search payload for the UI. Shared by the blocking and streaming views.

    /search never answers a question: it returns `redirect` to the chat tab instead
    and runs nothing, so `assist` is only ever a short summary over the listings.
    """
    cards = _build_cards(api_data.get('results'), api_data.get('focus'))
    page_info = _build_page(api_data.get('page'))
    total = page_info['total'] or api_data.get('total_count')

    return {
        'query': prompt,
        'redirect': _build_redirect(api_data.get('redirect')),
        'products': cards,
        'page': page_info,
        'assist': _build_assist(api_data.get('assist')),
        'sources': _build_sources(cards, total, api_data.get('retrieval')),
        'category': api_data.get('category') or '',
        'extracted_data': api_data.get('extracted_data') or {},
    }


def deep_research_api(request):
    """Agent tab, Deep research toggle on — the report renders in Agent, the listings in Search."""
    if request.method != 'POST':
        return JsonResponse({'error': 'Invalid request'}, status=400)

    try:
        data = json.loads(request.body)
    except ValueError:
        return JsonResponse({'error': 'Invalid JSON body'}, status=400)

    prompt = (data.get('prompt') or '').strip()
    if not prompt:
        return JsonResponse({'error': 'No prompt provided'}, status=400)

    try:
        max_steps = int(data.get('max_steps') or 6)
    except (TypeError, ValueError):
        max_steps = 6
    max_steps = max(1, min(max_steps, 12))

    research = _findle_post(
        '/deep-research',
        {'query': prompt, 'max_steps': max_steps},
        DEEP_RESEARCH_TIMEOUT,
    )
    if research is None:
        return JsonResponse({'error': 'Deep research service is unavailable'}, status=502)

    return JsonResponse(_research_response(research, prompt))


def _research_listings(prompt):
    """/deep-research answers with aggregates only, so pull the listings from /search."""
    return _findle_post(
        '/search',
        {'query': prompt, 'assist': 'off', 'route': 'search', 'per_page': SEARCH_PER_PAGE},
        SEARCH_TIMEOUT,
    ) or {}


def _build_steps(raw_steps):
    return [
        {
            'question': s.get('question') or '',
            'query': s.get('query') or '',
            'total': s.get('total'),
            'round': s.get('round'),
        }
        for s in (raw_steps or [])
        if isinstance(s, dict)
    ]


def _research_response(research, prompt, search_data=None):
    """Shape a /deep-research payload for the UI. Shared by the blocking and streaming views."""
    if search_data is None:
        search_data = _research_listings(prompt)

    cards = _build_cards(search_data.get('results'), search_data.get('focus'))
    page_info = _build_page(search_data.get('page'))
    report = research.get('report') or {}

    return {
        'query': prompt,
        'products': cards,
        'page': page_info,
        'sources': _build_sources(cards, page_info['total'] or search_data.get('total_count'),
                                  search_data.get('retrieval')),
        # Every round's listings are merged into one list, so [3] means the same
        # listing wherever it appears in the report.
        'citations': _build_citations(research.get('sources')),
        'report': {
            'goal': research.get('goal') or '',
            'summary': report.get('summary') or '',
            'findings': report.get('findings') or [],
            'gaps': report.get('gaps') or [],
        },
        'steps': _build_steps(research.get('steps')),
        'status': research.get('status') or '',
        'rounds': research.get('rounds'),
        'total_seen': research.get('total_seen'),
    }


def chat_memory_api(request, session_id):
    """Agent tab memory: read what the server kept, or wipe it.

    The wipe is what the bin button in the chat input calls. A 404 from the API
    means the session had already expired or the build has no memory routes —
    either way the next turn starts clean, so report success.
    """
    session_id = _clean_session_id(session_id)
    if not session_id:
        return JsonResponse({'error': 'Invalid session id'}, status=400)

    if request.method == 'DELETE':
        ok, status = _findle_delete(f'/chat/memory/{session_id}', MEMORY_TIMEOUT)
        if not ok and status not in (404, 0):
            return JsonResponse({'error': 'Could not clear the conversation'}, status=502)
        return JsonResponse({'cleared': True, 'session_id': session_id,
                             'supported': status not in (404, 0)})

    if request.method == 'GET':
        url = f"{FINDLE_API_BASE}/chat/memory/{session_id}"
        try:
            res = requests.get(url, headers={'accept': 'application/json'}, timeout=MEMORY_TIMEOUT)
        except Exception as e:
            print(f"[findle-api] GET {url} failed: {e}")
            return JsonResponse({'messages': [], 'supported': False})
        if res.status_code != 200:
            return JsonResponse({'messages': [], 'supported': False})
        try:
            body = res.json()
        except ValueError:
            return JsonResponse({'messages': [], 'supported': False})
        messages = body.get('messages') if isinstance(body, dict) else body
        return JsonResponse({'messages': messages or [], 'supported': True})

    return JsonResponse({'error': 'Invalid request'}, status=405)


# ── Map tab ──────────────────────────────────────────────────────────────────

MAP_TIMEOUT = 10
MAP_POINTS = 300
_SEARCH_ID_OK = re.compile(r'^[A-Za-z0-9]{6,64}$')
_stations_cache = {'at': 0.0, 'data': None}
_STATIONS_TTL = 3600


def _map_point(point):
    """One listing on the map: the popup shows the same facts as the result card."""
    region = point.get('region') or DEFAULT_REGION
    us = is_us_region(region)
    rooms = point.get('rooms')
    area = _to_float(point.get('total_area'))
    site_name = point.get('site_name') or ''
    title = point.get('title') or _build_title({
        'region': region, 'structured': {'rooms': rooms}, 'address': point.get('address'),
        'district': point.get('district'), 'product_id': point.get('product_id'),
    })
    return {
        'product_id': point.get('product_id') or '',
        'lat': _to_float(point.get('lat')),
        'lon': _to_float(point.get('lon')),
        'approximate': bool(point.get('approximate')),
        'title': title,
        'price': _to_float(point.get('price')),
        'currency': point.get('currency') or '',
        'monthly': point.get('transaction_type') == 'Rent',
        'rooms': rooms,
        'bathrooms': point.get('bathrooms'),
        # Like the result card: square feet in the US, square metres elsewhere (a Tashkent flat is not "861 sq ft")
        'units': 'us' if us else 'metric',
        'area_sqft': round(area * _SQFT_PER_M2) if us and area else None,
        'total_area': round(area) if not us and area else None,
        'district': point.get('district') or '',
        'neighborhood': point.get('neighborhood') or '',
        'address': point.get('address') or '',
        'metro': (point.get('metro') or {}).get('name') or '',
        'metro_m': (point.get('metro') or {}).get('distance_m'),
        'geo_match': point.get('geo_match') or [],
        'product_url': point.get('product_url') or None,
        'image_url': point.get('image_url') or None,
        'site_label': _SITE_LABELS.get(site_name, site_name),
    }


@gzip_page  # 200 points are about 100 KB of JSON, a sixth of that compressed
def geo_search_api(request, search_id):
    """Map tab: every located listing of a search (by search_id), its distance conditions and bounds."""
    if request.method != 'GET':
        return JsonResponse({'error': 'Invalid request'}, status=400)
    if not _SEARCH_ID_OK.match(search_id or ''):
        return JsonResponse({'error': 'Invalid search id'}, status=400)
    data, status = _findle_get(f'/geo/search/{search_id}', MAP_TIMEOUT, {'limit': MAP_POINTS})
    query = (request.GET.get('q') or '').strip()[:500]
    if data is None and status == 404 and query:
        # The API keeps a ranked list for a few minutes (SEARCH_CACHE_TTL). A map opened later than that came up
        # empty for Uzbek listings, whose cards carry no point. The query runs again (no written answer) and
        # the map takes that list.
        fresh = _findle_post('/search', {'query': query, 'assist': 'off', 'page': 1, 'per_page': 1}, SEARCH_TIMEOUT)
        fresh_id = str(((fresh or {}).get('page') or {}).get('search_id') or '')
        if _SEARCH_ID_OK.match(fresh_id):
            data, status = _findle_get(f'/geo/search/{fresh_id}', MAP_TIMEOUT, {'limit': MAP_POINTS})
    if data is None:
        # 404: the API keeps a search for a few minutes; the map then falls back to the cards on screen.
        return JsonResponse({'error': 'expired' if status == 404 else 'unavailable'},
                            status=404 if status == 404 else 502)
    return JsonResponse({
        'points': [_map_point(p) for p in data.get('points') or [] if isinstance(p, dict)],
        'near': data.get('near') or [],
        'total': data.get('total') or 0,
        'shown': data.get('shown') or 0,
        'located': data.get('located') or 0,
        'bounds': data.get('bounds'),
        # What the map fits (the named neighborhood or the listings) and that neighborhood's outline
        'focus': data.get('focus'),
        'area': data.get('area'),
    })


def geo_stations_api(request):
    """Rail stations for the map layer. They change with the city's map, so an hour of caching is plenty."""
    import time

    if request.method != 'GET':
        return JsonResponse({'error': 'Invalid request'}, status=400)
    now = time.time()
    if _stations_cache['data'] is not None and now - _stations_cache['at'] < _STATIONS_TTL:
        return JsonResponse(_stations_cache['data'])
    data, _status = _findle_get('/geo/stations', MAP_TIMEOUT, {'modes': 'bart,muni_metro,caltrain'})
    if data is None:
        return JsonResponse({'stations': []}, status=502)
    shaped = {'stations': [
        {'name': s.get('name') or '', 'mode': s.get('mode') or '', 'lines': s.get('lines') or [],
         'lat': _to_float(s.get('lat')), 'lon': _to_float(s.get('lon'))}
        for s in data.get('stations') or [] if isinstance(s, dict)
    ]}
    _stations_cache.update(at=now, data=shaped)
    return JsonResponse(shaped)


def _stream_response(generator):
    """Wrap a frame generator as an SSE response.

    X-Accel-Buffering matters behind nginx: without it nginx buffers the whole
    stream and the client sees nothing until the end, which defeats the point.
    """
    response = StreamingHttpResponse(generator, content_type='text/event-stream')
    response['Cache-Control'] = 'no-cache, no-transform'
    response['X-Accel-Buffering'] = 'no'
    return response


def search_stream_api(request):
    """Search tab, streamed: listings land in ~0.3s, the written answer follows.

    The browser always gets the same SSE contract. When the API build has no
    /search/stream, this synthesizes the same frames around one blocking call,
    so the front end never needs a second code path.
    """
    if request.method != 'POST':
        return JsonResponse({'error': 'Invalid request'}, status=400)

    try:
        data = json.loads(request.body)
    except ValueError:
        return JsonResponse({'error': 'Invalid JSON body'}, status=400)

    prompt = (data.get('prompt') or '').strip()
    if not prompt:
        return JsonResponse({'error': 'No prompt provided'}, status=400)

    try:
        page = max(1, int(data.get('page') or 1))
    except (TypeError, ValueError):
        page = 1

    payload = {'query': prompt, 'assist': 'auto', 'page': page, 'per_page': SEARCH_PER_PAGE}
    search_id = (data.get('search_id') or '').strip()
    if search_id:
        payload['search_id'] = search_id
    _apply_route(payload, data, ('auto', 'search'))

    def frames():
        upstream = _findle_stream('/search/stream', payload, SEARCH_TIMEOUT)

        if upstream is None:
            # No streaming upstream — same frames, one blocking call.
            yield _sse('start', {'query': prompt, 'streamed': False})
            api_data = _findle_post('/search', payload, SEARCH_TIMEOUT)
            if api_data is None:
                yield _sse('error', {'message': 'Search service is unavailable'})
                return
            shaped = _search_response(api_data, prompt)
            if shaped['redirect']:
                yield _sse('redirect', shaped['redirect'])
                yield _sse('done', shaped)
                return
            yield _sse('results', {'products': shaped['products'], 'page': shaped['page'],
                                   'sources': shaped['sources']})
            if shaped['assist']['answer']:
                yield _sse('assist', shaped['assist'])
            yield _sse('done', shaped)
            return

        yield _sse('start', {'query': prompt, 'streamed': True})
        final = None
        try:
            for event, body in _iter_sse(upstream):
                if event == 'results':
                    rows = body.get('results') if isinstance(body, dict) else body
                    cards = _build_cards(rows, body.get('focus') if isinstance(body, dict) else None)
                    page_block = _build_page((body or {}).get('page') if isinstance(body, dict) else None)
                    yield _sse('results', {
                        'products': cards,
                        'page': page_block,
                        'sources': _build_sources(cards, page_block['total'],
                                                  (body or {}).get('retrieval') if isinstance(body, dict) else None),
                    })
                elif event == 'redirect':
                    yield _sse('redirect', _build_redirect(_unwrap(body, 'redirect')))
                elif event == 'stage':
                    yield _sse('stage', body if isinstance(body, dict) else {'name': str(body)})
                elif event == 'delta':
                    # Whole sentences, not raw tokens: the API only releases text
                    # that has been checked against the facts.
                    text = body.get('text') if isinstance(body, dict) else str(body)
                    if text:
                        yield _sse('delta', {'text': text})
                elif event == 'assist':
                    yield _sse('assist', _build_assist(_unwrap(body, 'assist')))
                elif event == 'done':
                    final = _search_response(_unwrap(body, 'result'), prompt)
                    yield _sse('done', final)
                elif event == 'error':
                    yield _sse('error', body if isinstance(body, dict) else {'message': str(body)})
        except Exception as e:
            print(f"[findle-api] search stream broke: {e}")
            yield _sse('error', {'message': 'The search stream ended early'})
            return

        if final is None:
            # Upstream closed without `done`; nothing usable was assembled.
            yield _sse('error', {'message': 'The search stream ended early'})

    return _stream_response(frames())


def deep_research_stream_api(request):
    """Agent tab, Deep research on: each round is shown the moment it lands."""
    if request.method != 'POST':
        return JsonResponse({'error': 'Invalid request'}, status=400)

    try:
        data = json.loads(request.body)
    except ValueError:
        return JsonResponse({'error': 'Invalid JSON body'}, status=400)

    prompt = (data.get('prompt') or '').strip()
    if not prompt:
        return JsonResponse({'error': 'No prompt provided'}, status=400)

    try:
        max_steps = int(data.get('max_steps') or 6)
    except (TypeError, ValueError):
        max_steps = 6
    max_steps = max(1, min(max_steps, 12))

    payload = {'query': prompt, 'max_steps': max_steps}

    def frames():
        upstream = _findle_stream('/deep-research/stream', payload, DEEP_RESEARCH_TIMEOUT)

        if upstream is None:
            yield _sse('start', {'query': prompt, 'streamed': False})
            research = _findle_post('/deep-research', payload, DEEP_RESEARCH_TIMEOUT)
            if research is None:
                yield _sse('error', {'message': 'Deep research service is unavailable'})
                return
            shaped = _research_response(research, prompt)
            for step in shaped['steps']:
                yield _sse('step', step)
            yield _sse('done', shaped)
            return

        yield _sse('start', {'query': prompt, 'streamed': True})
        final = None
        try:
            for event, body in _iter_sse(upstream):
                if event == 'plan':
                    yield _sse('plan', {
                        'goal': (body or {}).get('goal') or '',
                        'steps': _build_steps((body or {}).get('steps')),
                    })
                elif event == 'step':
                    step = _build_steps([_unwrap(body, 'step')])
                    if step:
                        # `index` rides on the envelope, not the step itself.
                        step[0]['index'] = (body or {}).get('index')
                        yield _sse('step', step[0])
                elif event == 'round':
                    yield _sse('round', body if isinstance(body, dict) else {'round': body})
                elif event == 'report':
                    report = _unwrap(body, 'report')
                    yield _sse('report', {
                        'goal': (body or {}).get('goal') or '',
                        'summary': report.get('summary') or '',
                        'findings': report.get('findings') or [],
                        'gaps': report.get('gaps') or [],
                        'citations': _build_citations((body or {}).get('sources')),
                    })
                elif event == 'done':
                    final = _research_response(_unwrap(body, 'result'), prompt)
                    yield _sse('done', final)
                elif event == 'error':
                    yield _sse('error', body if isinstance(body, dict) else {'message': str(body)})
        except Exception as e:
            print(f"[findle-api] deep research stream broke: {e}")
            yield _sse('error', {'message': 'The research stream ended early'})
            return

        if final is None:
            yield _sse('error', {'message': 'The research stream ended early'})

    return _stream_response(frames())


def _selected_product_ids(context_product, tagged_products):
    """The listings the user @-mentioned. The agent reads their real fields from the database."""
    ids = []
    for product in [context_product, *(tagged_products if isinstance(tagged_products, list) else [])]:
        pid = str(product.get('product_id') or '').strip() if isinstance(product, dict) else ''
        if pid and pid not in ids:
            ids.append(pid)
    return ids[:MAX_SELECTED_PRODUCTS]


def _build_history(history):
    """Sanitize the transcript the client replays — the chat API keeps no state of its own."""
    clean = []
    for msg in (history or []):
        if not isinstance(msg, dict):
            continue
        role = msg.get('role')
        content = (msg.get('content') or '').strip()
        if role in ('user', 'assistant') and content:
            clean.append({'role': role, 'content': content[:4000]})
    return clean[-MAX_HISTORY:]


INTENT_KINDS = ('search', 'statistics', 'compare', 'prompt', 'complex_search')


def chat_intent_api(request):
    """The intent a chat message reads as, while /chat is still working on it.

    /chat has no stream and only names its intent in the finished reply. The
    /search stream runs the same classifier first thing: its opening frame is
    either `redirect` (a question: reason "statistics_intent", "small_talk", ...)
    or the `extract` stage carrying `intent` (a cached query skips straight to
    `cache`, which is a search too). Read up to that frame, then hang
    up — nothing after it matters here. Anything unrecognised is "chat".
    """
    if request.method != 'POST':
        return JsonResponse({'error': 'Invalid request'}, status=400)

    try:
        data = json.loads(request.body)
    except ValueError:
        return JsonResponse({'error': 'Invalid JSON body'}, status=400)

    prompt = (data.get('prompt') or '').strip()
    if not prompt:
        return JsonResponse({'error': 'No prompt provided'}, status=400)

    upstream = _findle_stream('/search/stream',
                              {'query': prompt[:2000], 'assist': 'off', 'page': 1, 'per_page': 1},
                              INTENT_TIMEOUT)
    if upstream is None:
        return JsonResponse({'intent': ''})

    intent = ''
    frames = _iter_sse(upstream)
    try:
        for event, body in frames:
            if event == 'redirect':
                reason = (_unwrap(body, 'redirect').get('reason') or '')
                intent = reason[:-len('_intent')] if reason.endswith('_intent') else reason
                break
            if event == 'stage' and isinstance(body, dict) and body.get('name') == 'extract':
                intent = ((body.get('intent') or {}).get('name') or '')
                break
            if event in ('stage', 'results'):
                # A cached query skips `extract`; any search work at all means
                # it was not a question, which is redirected before anything runs.
                intent = 'search'
                break
            if event in ('done', 'error'):
                break
    except Exception as e:
        print(f"[findle-api] intent stream broke: {e}")
    finally:
        frames.close()

    return JsonResponse({'intent': intent if intent in INTENT_KINDS else 'chat'})


def ai_chat_api(request):
    """Agent tab — proxies POST /chat. The model calls the tools; Python computes the numbers."""
    if request.method != 'POST':
        return JsonResponse({'error': 'Invalid request'}, status=400)

    try:
        data = json.loads(request.body)
    except ValueError:
        return JsonResponse({'error': 'Invalid JSON body'}, status=400)

    prompt = (data.get('prompt') or '').strip()
    if not prompt:
        return JsonResponse({'error': 'No prompt provided'}, status=400)

    # Findle chat — grounded in the real listing data
    payload = {'message': prompt[:2000], 'history': _build_history(data.get('history'))}
    product_ids = _selected_product_ids(data.get('context_product'), data.get('tagged_products'))
    if product_ids:
        payload['product_ids'] = product_ids
    # With a session the API remembers the last 10 messages itself. The replayed
    # history stays in the payload: it is the authoritative copy, and it keeps
    # the turn correct if the session has expired or the request lands on a
    # replica that never saw it.
    session_id = _clean_session_id(data.get('session_id'))
    if session_id:
        payload['session_id'] = session_id
    if data.get('route') in ('auto', 'chat'):
        payload['route'] = data['route']

    chat = _findle_post('/chat', payload, CHAT_TIMEOUT)
    redirect = _build_redirect((chat or {}).get('redirect'))
    if redirect and redirect['auto'] and not (chat or {}).get('reply'):
        # A plain listing request: the API ran nothing and hands it to the Search tab.
        return JsonResponse({'redirect': redirect, 'session_id': session_id})

    if chat and chat.get('reply'):
        listings, page_info, search_query, focus = _chat_listings(chat, prompt, selected=bool(product_ids))
        cards = _build_cards(listings, focus)
        return JsonResponse({
            'response': chat['reply'],
            'highlights': chat.get('highlights') or [],
            'questions': _llm_questions(chat.get('suggestions'), chat.get('source')),
            'products': cards,
            'page': page_info,
            'sources': _build_sources(cards, (page_info or {}).get('total') or len(cards)),
            'citations': _build_citations(chat.get('sources')),
            'intent': chat.get('intent') or '',
            # Why the turn ended the way it did: planned / answer / no_tools ...
            'stop_reason': (chat.get('meta') or {}).get('stop_reason') or '',
            'search_query': search_query,
            'tools': _build_tool_calls(chat.get('tool_calls')),
            'source': chat.get('source') or 'findle',
            'session_id': session_id,
            # auto=false: the reply stands, Search is only offered alongside it.
            'redirect': redirect,
        })

    # No grounded answer: say so. An unchecked model here could invent prices.
    return JsonResponse({'error': 'Assistant is unavailable right now.'}, status=502)

@login_required
def save_chat(request):
    """Save endpoint — saves the current search result to the database only when user clicks save button."""
    if request.method == 'POST':
        data = json.loads(request.body)
        prompt = data.get('prompt')
        response_text = data.get('response', '')
        reasoning_steps = data.get('reasoning_steps', [])
        products = data.get('products', [])

        if not prompt:
            return JsonResponse({'error': 'No prompt provided'}, status=400)

        # Create new conversation
        title = prompt[:50] + '...' if len(prompt) > 50 else prompt
        conversation = Conversation.objects.create(user=request.user, title=title)

        # Save user message
        Message.objects.create(
            conversation=conversation,
            role='user',
            content=prompt
        )

        # Save AI message
        Message.objects.create(
            conversation=conversation,
            role='ai',
            content=response_text,
            reasoning_steps=reasoning_steps,
            recommended_products=products
        )

        return JsonResponse({
            'status': 'success',
            'conversation_id': conversation.id,
            'title': conversation.title
        })
    return JsonResponse({'error': 'Invalid request'}, status=400)

@login_required
def rename_chat(request, chat_id):
    if request.method == 'POST':
        conversation = get_object_or_404(Conversation, id=chat_id, user=request.user)
        data = json.loads(request.body)
        new_title = data.get('title')
        if new_title:
            conversation.title = new_title
            conversation.save()
            return JsonResponse({'status': 'success', 'title': conversation.title})
    return JsonResponse({'error': 'Invalid request'}, status=400)

@login_required
def delete_chat(request, chat_id):
    if request.method == 'DELETE':
        conversation = get_object_or_404(Conversation, id=chat_id, user=request.user)
        conversation.delete()
        return JsonResponse({'status': 'success'})
    return JsonResponse({'error': 'Invalid request'}, status=400)

@login_required
def delete_message(request, message_id):
    if request.method == 'DELETE':
        msg = get_object_or_404(Message, id=message_id, conversation__user=request.user)
        
        # If user message, also try to delete the next AI message
        if msg.role == 'user':
            next_msg = Message.objects.filter(
                conversation=msg.conversation, 
                id__gt=msg.id, 
                role='ai'
            ).order_by('id').first()
            if next_msg:
                next_msg.delete()
        
        msg.delete()
        return JsonResponse({'status': 'success'})
    return JsonResponse({'error': 'Invalid request'}, status=400)

@login_required
def get_conversation(request, conversation_id):
    conversation = get_object_or_404(Conversation, id=conversation_id, user=request.user)
    messages = conversation.messages.order_by('created_at')
    
    messages_data = [{
        'id': msg.id,
        'role': msg.role,
        'content': msg.content,
        'reasoning_steps': msg.reasoning_steps,
        'recommended_products': msg.recommended_products
    } for msg in messages]

    return JsonResponse({
        'id': conversation.id,
        'title': conversation.title,
        'messages': messages_data
    })
