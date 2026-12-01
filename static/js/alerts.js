/* Alerts tab: a description that notifies when a new listing matches it.
 *
 * The Findle API keeps the alerts and, as listings are crawled and extracted, records the new ones
 * that match (the search's own conditions, no language model). This file draws the tab, the unread
 * number on it and the bell button's "save as alert". Notification cards are built by the Search
 * tab's own card builder (window.FindleCards), so a new listing here looks like a search result.
 */
(function () {
    'use strict';

    // The tab's number is asked every minute. While the Alerts tab is on screen the list and the open alert's newest
    // listings are asked every 15 seconds, so a new match appears without a reload (owner, 2026-12-01).
    const POLL_MS = 60000;
    const LIVE_MS = 15000;
    const PAGE = 24;
    // A new listing is read once its card has been on the screen: 60% of it for a second, with the page in front
    // (owner, 2026-12-01: opening an alert used to mark all of its listings read at once). Marks go out in batches.
    const SEEN_RATIO = 0.6;
    const SEEN_DWELL_MS = 1000;
    const SEEN_BATCH_MS = 600;

    const t = (key, fallback) => (window.t ? window.t(key, fallback) : fallback);

    function escapeHTML(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function csrfToken() {
        const match = document.cookie.match(/(?:^|;\s*)csrftoken=([^;]+)/);
        return match ? decodeURIComponent(match[1]) : '';
    }

    // keepalive: the request outlives the page (read cards sent as a phone switches to another app)
    async function request(method, url, body, keepalive) {
        const headers = { 'Accept': 'application/json', 'X-CSRFToken': csrfToken() };
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        try {
            const res = await fetch(url, {
                method, headers, credentials: 'same-origin', keepalive: Boolean(keepalive),
                body: body !== undefined ? JSON.stringify(body) : undefined,
            });
            let data = {};
            try { data = await res.json(); } catch (e) { data = {}; }
            return { ok: res.ok, status: res.status, data: data || {} };
        } catch (e) {
            return { ok: false, status: 0, data: {} };
        }
    }

    function formatDate(value) {
        if (!value) return '';
        const date = new Date(value);
        if (isNaN(date.getTime())) return '';
        return date.toLocaleString(document.documentElement.lang || undefined, {
            day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit',
        });
    }

    /* ── Unread number on the tab ─────────────────────────────────────── */

    // newestId: the newest notification drawn for the open alert, so a refresh adds only what came after it
    // pendingOpen: an alert to open once the tab is drawn (a clicked browser notification, a /?alert= link)
    // browserOn: this browser gets notifications now (push.js) — an alert shows its notifications on only then
    const state = { unread: 0, alerts: [], selectedId: null, container: null, pollStarted: false,
                    timer: null, refreshing: false, newestId: 0, pendingOpen: null, browserOn: false };

    function setBadge(count) {
        state.unread = count || 0;
        document.querySelectorAll('#tab-alert, #landing-tab-alert').forEach(tab => {
            let badge = tab.querySelector('.alert-tab-badge');
            if (!state.unread) {
                if (badge) badge.remove();
                return;
            }
            if (!badge) {
                badge = document.createElement('span');
                badge.className = 'alert-tab-badge';
                tab.appendChild(badge);
            }
            badge.textContent = state.unread > 99 ? '99+' : String(state.unread);
            badge.title = t('alert_unread_title', 'New matching listings');
        });
    }

    async function refreshBadge() {
        if (window.isAuthenticated !== true) return;
        const res = await request('GET', '/api/alerts/unread/');
        if (res.ok && res.data.status === 'success') setBadge(res.data.unread);
    }

    // The Alerts tab draws into the page's shared results container: it is on screen while that container is shown
    // and still holds the tab's layout (another tab replaces it)
    function alertsOnScreen() {
        const box = state.container;
        return !!(box && box.isConnected && box.getClientRects().length && box.querySelector('.alerts-page-container'));
    }

    function schedule(ms) {
        clearTimeout(state.timer);
        state.timer = setTimeout(tick, ms);
    }

    async function tick() {
        if (!document.hidden) {
            if (alertsOnScreen()) await refreshAlerts();
            else await refreshBadge();
        }
        schedule(alertsOnScreen() ? LIVE_MS : POLL_MS);
    }

    function startPolling() {
        if (state.pollStarted || window.isAuthenticated !== true) return;
        state.pollStarted = true;
        tick();
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) {
                flushSeen(true);
                return;
            }
            tick();
            resumeSeen();
        });
    }

    /* ── Read on sight ─────────────────────────────────────────────────── */

    // visible: unseen cards on screen now; timers: their one-second wait; queue: read ones not yet sent
    const sight = { observer: null, visible: new Set(), timers: new Map(), queue: new Map(), flushTimer: null };

    function sightObserver() {
        if (sight.observer || typeof IntersectionObserver === 'undefined') return sight.observer;
        sight.observer = new IntersectionObserver(entries => {
            entries.forEach(entry => {
                const card = entry.target;
                if (entry.isIntersecting && entry.intersectionRatio >= SEEN_RATIO) {
                    sight.visible.add(card);
                    armSeen(card);
                } else {
                    sight.visible.delete(card);
                    disarmSeen(card);
                }
            });
        }, { threshold: [0, SEEN_RATIO, 1] });
        return sight.observer;
    }

    function armSeen(card) {
        if (sight.timers.has(card) || document.hidden) return;
        sight.timers.set(card, setTimeout(() => {
            sight.timers.delete(card);
            if (!document.hidden && sight.visible.has(card)) markCardSeen(card);
        }, SEEN_DWELL_MS));
    }

    function disarmSeen(card) {
        clearTimeout(sight.timers.get(card));
        sight.timers.delete(card);
    }

    // The page came back to the front: the cards still on screen start their second again
    function resumeSeen() {
        sight.visible.forEach(card => armSeen(card));
    }

    function watchUnseen(card) {
        const observer = sightObserver();
        if (observer) observer.observe(card);
    }

    // Another alert opens or the tab is drawn again: the old cards are no longer watched (read ones still go out)
    function forgetSight() {
        if (sight.observer) sight.observer.disconnect();
        if (pager.observer) pager.observer.disconnect();
        sight.timers.forEach(timer => clearTimeout(timer));
        sight.timers.clear();
        sight.visible.clear();
    }

    function markCardSeen(card) {
        if (sight.observer) sight.observer.unobserve(card);
        sight.visible.delete(card);
        card.classList.remove('unseen');
        card.classList.add('read-now');
        sight.queue.set(Number(card.dataset.matchId), { alertId: Number(card.dataset.alertId), card });
        clearTimeout(sight.flushTimer);
        sight.flushTimer = setTimeout(flushSeen, SEEN_BATCH_MS);
    }

    // leaving: the page is going to the background, so the request must outlive it
    async function flushSeen(leaving) {
        clearTimeout(sight.flushTimer);
        if (!sight.queue.size) return;
        const batch = new Map(sight.queue);
        sight.queue.clear();
        const res = await request('POST', '/api/alerts/notifications/seen/', { ids: [...batch.keys()] }, leaving);
        if (!res.ok) {
            // Not saved: those cards are new again and count once more when they are seen
            batch.forEach(({ card }) => {
                if (!card.isConnected) return;
                card.classList.add('unseen');
                card.classList.remove('read-now');
                const observer = sightObserver();
                if (observer) observer.observe(card);
            });
            return;
        }
        setBadge(res.data.unread || 0);
        const perAlert = new Map();
        batch.forEach(({ alertId }) => perAlert.set(alertId, (perAlert.get(alertId) || 0) + 1));
        perAlert.forEach((count, alertId) => {
            const alert = state.alerts.find(item => item.id === alertId);
            if (alert) alert.unread = Math.max(0, Number(alert.unread || 0) - count);
        });
        if (alertsOnScreen()) renderList();
    }

    /* ── The next page by itself ───────────────────────────────────────── */

    // Reaching the end of an alert's listings loads the next page, so scrolling on reads them on (a phone goes
    // through hundreds); the "Show more" button stays for a browser without IntersectionObserver
    const pager = { observer: null };

    function watchMore(more) {
        if (!more || typeof IntersectionObserver === 'undefined') return;
        if (!pager.observer) {
            pager.observer = new IntersectionObserver(entries => {
                entries.forEach(entry => {
                    if (entry.isIntersecting && !entry.target.hidden && entry.target.isConnected) entry.target.click();
                });
            }, { rootMargin: '0px 0px 300px 0px' });
        }
        pager.observer.observe(more);
    }

    /* ── Toast ─────────────────────────────────────────────────────────── */

    function toast(message, kind) {
        const box = document.createElement('div');
        box.className = `alert-toast alert-toast-${kind === 'error' ? 'error' : 'success'}`;
        box.setAttribute('role', 'status');
        const icon = document.createElement('i');
        icon.className = kind === 'error' ? 'fa-solid fa-circle-exclamation' : 'fa-solid fa-bell';
        const text = document.createElement('span');
        text.textContent = message;
        box.append(icon, text);
        document.body.appendChild(box);
        setTimeout(() => box.classList.add('hide'), kind === 'error' ? 6000 : 3500);
        setTimeout(() => box.remove(), kind === 'error' ? 6500 : 4000);
    }

    /* ── Create (bell button, the form in the tab) ─────────────────────── */

    async function create(query) {
        query = (query || '').trim();
        if (!query) {
            toast(t('alert_describe_first', 'Describe what you are looking for first.'), 'error');
            return null;
        }
        const res = await request('POST', '/api/alerts/', { query });
        if (!res.ok) {
            toast(res.data.message || t('alert_save_failed', 'Could not save the alert.'), 'error');
            return null;
        }
        const preview = res.data.preview || {};
        const count = Number(preview.current || 0);
        toast(count
            ? `${t('alert_saved', 'Alert saved. New matching listings will appear in Alerts.')} ${t('alert_matching_now', 'Matching now:')} ${count}`
            : t('alert_saved', 'Alert saved. New matching listings will appear in Alerts.'), 'success');
        refreshBadge();
        return res.data.alert || null;
    }

    /* ── The tab ───────────────────────────────────────────────────────── */

    // Values only, no labels: "Chilonzor", "2 xonali", "≤ 600 USD", "metro ≤ 800 m". The API words each value
    // to stand alone (`value`); `text` is the older answer. The label stays as the tooltip.
    function conditionChips(alert, limit) {
        const chips = (alert.conditions || []).slice(0, limit || 99);
        return chips.map(chip => `<span class="alert-chip" title="${escapeHTML(chip.label)}">${escapeHTML(chip.value || chip.text)}</span>`).join('');
    }

    function layout(container, prefill) {
        container.innerHTML = `
            <div class="alerts-page-container">
                <div class="alerts-sidebar">
                    <div class="alerts-sidebar-header">
                        <div class="alerts-sidebar-header-left">
                            <div class="alerts-sidebar-icon"><i class="fa-solid fa-bell"></i></div>
                            <div>
                                <div class="alerts-sidebar-title">${escapeHTML(t('my_alerts', 'My alerts'))}</div>
                                <div class="alerts-sidebar-subtitle">${escapeHTML(t('alerts_subtitle', 'New listings that match your description'))}</div>
                            </div>
                        </div>
                        <span class="alerts-count-badge" id="alerts-count">0</span>
                    </div>
                    <form class="alert-new-form" id="alert-new-form" novalidate>
                        <textarea id="alert-new-input" class="alert-new-input" rows="2" maxlength="500"
                            placeholder="${escapeHTML(t('alert_new_placeholder', 'e.g. 2 bedroom in Mission under $4000'))}"></textarea>
                        <button type="submit" class="alert-new-btn" id="alert-new-btn">
                            <i class="fa-regular fa-bell"></i> ${escapeHTML(t('alert_create', 'Create alert'))}
                        </button>
                        <div class="alert-new-error" id="alert-new-error" hidden></div>
                    </form>
                    <div class="alerts-list-container" id="alerts-list"></div>
                </div>
                <div class="alert-detail-view" id="alert-detail"></div>
            </div>`;
        const input = container.querySelector('#alert-new-input');
        if (prefill) input.value = prefill;

        container.querySelector('#alert-new-form').addEventListener('submit', async (event) => {
            event.preventDefault();
            const button = container.querySelector('#alert-new-btn');
            const errorBox = container.querySelector('#alert-new-error');
            const query = input.value.trim();
            errorBox.hidden = true;
            if (!query) {
                errorBox.textContent = t('alert_describe_first', 'Describe what you are looking for first.');
                errorBox.hidden = false;
                return;
            }
            button.disabled = true;
            // Browser notifications are asked for now, while the click still counts (push.js offer); the server
            // switches the new alert on like the others. The alert is saved whatever the answer.
            const asking = window.FindlePush ? window.FindlePush.offer() : Promise.resolve(null);
            const res = await request('POST', '/api/alerts/', { query });
            button.disabled = false;
            asking.then(pushAnswer);
            if (!res.ok) {
                errorBox.textContent = res.data.message || t('alert_save_failed', 'Could not save the alert.');
                errorBox.hidden = false;
                return;
            }
            input.value = '';
            if (window.FindlePush) window.FindlePush.config(true);
            const alert = res.data.alert;
            await loadAlerts(alert ? alert.id : null, res.data.preview);
            // A phone shows one pane: open the new alert, where it says how many listings match now.
            // The class only has an effect in the phone layout (mobile_responsive.css).
            const page = container.querySelector('.alerts-page-container');
            if (page && alert) page.classList.add('mobile-detail-active');
        });
        input.addEventListener('keydown', (event) => {
            if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault();
                container.querySelector('#alert-new-form').requestSubmit();
            }
        });
    }

    function renderList() {
        const list = state.container.querySelector('#alerts-list');
        const count = state.container.querySelector('#alerts-count');
        if (count) count.textContent = String(state.alerts.length);
        if (!list) return;
        if (!state.alerts.length) {
            list.innerHTML = `
                <div class="alerts-list-empty">
                    <i class="fa-regular fa-bell-slash"></i>
                    <p>${escapeHTML(t('no_alerts_saved', 'No alerts saved yet'))}</p>
                    <span>${escapeHTML(t('alerts_how', 'Describe a listing above, or press the bell next to the search box.'))}</span>
                </div>`;
            return;
        }
        list.innerHTML = '';
        state.alerts.forEach(alert => {
            const item = document.createElement('div');
            item.className = 'alert-item' + (alert.id === state.selectedId ? ' active' : '') + (alert.active ? '' : ' paused');
            item.dataset.alertId = alert.id;
            // A row like a Telegram chat, no icons (alerts.css .alert-item)
            const status = !alert.active
                ? `<span class="alert-status-paused">${escapeHTML(t('alert_paused', 'Paused'))}</span>`
                : escapeHTML(alert.last_match_at ? formatDate(alert.last_match_at) : t('alert_waiting', 'Waiting for new listings'));
            const pushIcon = pushShown(alert)
                ? `<i class="fa-solid fa-bell alert-item-push" title="${escapeHTML(t('alert_push_on', 'Notifications on'))}"></i>` : '';
            item.innerHTML = `
                <div class="alert-item-header">
                    <div class="alert-item-prompt">${pushIcon}${escapeHTML(alert.name || alert.query)}</div>
                    ${alert.unread ? `<span class="alert-unread-badge">${alert.unread > 99 ? '99+' : alert.unread}</span>` : ''}
                </div>
                <div class="alert-item-chips">${conditionChips(alert, 3)}</div>
                <div class="alert-item-time">${status}</div>`;
            item.addEventListener('click', () => {
                selectAlert(alert.id);
                const page = state.container.querySelector('.alerts-page-container');
                if (page) page.classList.add('mobile-detail-active');
            });
            list.appendChild(item);
        });
    }

    function renderEmptyDetail() {
        const detail = state.container.querySelector('#alert-detail');
        if (!detail) return;
        forgetSight();
        // Alerts exist but none is open yet: say how to open one, not how to make one.
        const title = state.alerts.length
            ? t('alerts_pick_title', 'Choose an alert')
            : t('alerts_empty_title', 'Get told about new listings');
        const text = state.alerts.length
            ? t('alerts_pick_text', 'Open an alert to see the new listings that match it.')
            : t('alerts_empty_text', 'Write what you are looking for. When a newly found listing matches it, it appears here and the Alerts tab shows a number.');
        detail.innerHTML = `
            <div class="alert-detail-empty">
                <div class="alert-detail-empty-icon"><i class="fa-regular fa-bell"></i></div>
                <h3>${escapeHTML(title)}</h3>
                <p>${escapeHTML(text)}</p>
            </div>`;
    }

    async function loadAlerts(selectId, preview) {
        const res = await request('GET', '/api/alerts/');
        if (!res.ok) {
            const list = state.container.querySelector('#alerts-list');
            if (list) {
                list.innerHTML = `<div class="alerts-list-empty error"><i class="fa-solid fa-triangle-exclamation"></i>
                    <p>${escapeHTML(res.data.message || t('alerts_unavailable', 'Alerts are unavailable right now. Try again later.'))}</p></div>`;
            }
            return;
        }
        state.alerts = res.data.alerts || [];
        setBadge(res.data.unread || 0);
        // Only an alert the user chose stays open: the one just created, or the one already open.
        // Nothing opens by itself: the user picks one, and its new listings turn read only as their
        // cards come on screen (read on sight above).
        const keep = state.alerts.find(alert => alert.id === (selectId || state.selectedId)) || null;
        state.selectedId = keep ? keep.id : null;
        renderList();
        if (keep) selectAlert(keep.id, preview);
        else renderEmptyDetail();
    }

    function selectAlert(alertId, preview) {
        state.selectedId = alertId;
        state.container.querySelectorAll('.alert-item').forEach(item => {
            item.classList.toggle('active', Number(item.dataset.alertId) === alertId);
        });
        const alert = state.alerts.find(item => item.id === alertId);
        if (alert) renderDetail(alert, preview);
    }

    function renderDetail(alert, preview) {
        const detail = state.container.querySelector('#alert-detail');
        if (!detail) return;
        forgetSight();
        state.newestId = 0;
        const matchingNow = preview && preview.current != null
            ? `<div class="alert-preview-note"><i class="fa-solid fa-circle-info"></i>
                ${escapeHTML(t('alert_matching_now', 'Matching now:'))} ${escapeHTML(preview.current)}.
                ${escapeHTML(t('alert_only_new', 'You will be told only about listings that appear from now on.'))}</div>`
            : '';
        detail.innerHTML = `
            <div class="alert-detail-content-wrapper">
                <div class="mobile-sticky-header">
                    <button class="mobile-back-btn" id="mobile-alert-back" type="button">
                        <i class="fa-solid fa-chevron-left"></i> ${escapeHTML(t('back', 'Back'))}
                    </button>
                </div>
                <div class="alert-detail-header">
                    <div class="alert-detail-main">
                        <div class="alert-detail-header-info">
                            <div class="alert-detail-title-wrapper">
                                <input type="text" id="alert-prompt-input" class="alert-detail-title-input" maxlength="500"
                                    value="${escapeHTML(alert.query)}" readonly>
                                <button class="edit-prompt-btn" id="edit-alert-prompt-btn" type="button" title="${escapeHTML(t('alert_edit', 'Edit description'))}">
                                    <i class="fa-solid fa-pen"></i>
                                </button>
                            </div>
                            <div class="alert-detail-meta">
                                <span class="alert-detail-meta-item"><i class="fa-regular fa-calendar"></i> ${escapeHTML(formatDate(alert.created_at))}</span>
                                <span class="alert-detail-meta-item" id="alert-matches">${matchesText(alert)}</span>
                                <span class="alert-detail-meta-item ${alert.active ? 'alert-on' : 'alert-off'}">
                                    <i class="fa-solid ${alert.active ? 'fa-circle-check' : 'fa-circle-pause'}"></i>
                                    ${escapeHTML(alert.active ? t('alert_active', 'Active') : t('alert_paused', 'Paused'))}
                                </span>
                            </div>
                        </div>
                        <div class="alert-conditions" title="${escapeHTML(t('alert_conditions_title', 'How the description was understood'))}">${conditionChips(alert)}</div>
                        ${alert.ignored ? `<div class="alert-ignored"><i class="fa-regular fa-circle-question"></i>
                            ${escapeHTML(t('alert_ignored', 'Not used as conditions:'))} <em>${escapeHTML(alert.ignored)}</em></div>` : ''}
                        <div class="alert-edit-error" id="alert-edit-error" hidden></div>
                        ${matchingNow}
                    </div>
                    <div class="alert-detail-actions">
                        ${window.FindlePush ? `<button class="alert-action-btn alert-push-btn" id="alert-push-btn" type="button"
                            title="${escapeHTML(t('alert_push_title', 'Send this alert\'s new listings as browser notifications'))}"></button>` : ''}
                        <button class="alert-action-btn" id="alert-toggle-btn" type="button">
                            <i class="fa-solid ${alert.active ? 'fa-pause' : 'fa-play'}"></i>
                            ${escapeHTML(alert.active ? t('alert_pause', 'Pause') : t('alert_resume', 'Resume'))}
                        </button>
                        <button class="alert-action-btn alert-action-btn-search" id="re-search-btn" type="button">
                            <i class="fa-solid fa-magnifying-glass"></i> ${escapeHTML(t('alert_search_now', 'Search now'))}
                        </button>
                        <button class="alert-action-btn alert-action-btn-delete" id="delete-alert-btn" type="button">
                            <i class="fa-regular fa-trash-can"></i> ${escapeHTML(t('delete', 'Delete'))}
                        </button>
                    </div>
                </div>
                <div class="alert-products-section">
                    <div class="alert-products-title">${escapeHTML(t('alert_new_listings', 'New listings'))}</div>
                    <div class="alert-products-grid" id="alert-cards"></div>
                    <div class="alert-products-empty" id="alert-cards-empty" hidden>
                        <i class="fa-regular fa-hourglass"></i>
                        ${escapeHTML(t('alert_no_listings', 'No new matching listings yet. They will appear here as soon as they are found.'))}
                    </div>
                    <button class="alert-load-more" id="alert-load-more" type="button" hidden>${escapeHTML(t('alert_load_more', 'Show more'))}</button>
                </div>
            </div>`;

        detail.querySelector('#mobile-alert-back').addEventListener('click', () => {
            const page = state.container.querySelector('.alerts-page-container');
            if (page) page.classList.remove('mobile-detail-active');
        });
        detail.querySelector('#alert-toggle-btn').addEventListener('click', () => update(alert, { active: !alert.active }));
        bindPush(detail.querySelector('#alert-push-btn'), alert);
        detail.querySelector('#re-search-btn').addEventListener('click', () => searchNow(alert.query));
        bindDelete(detail.querySelector('#delete-alert-btn'), alert);
        bindEdit(detail, alert);
        loadNotifications(alert, null);
    }

    /* ── Browser notifications for one alert (static/js/push.js) ──────── */

    function drawPush(button, on) {
        if (!button) return;
        button.classList.toggle('on', on);
        button.setAttribute('aria-pressed', on ? 'true' : 'false');
        button.innerHTML = `<i class="${on ? 'fa-solid fa-bell' : 'fa-regular fa-bell-slash'}"></i>
            ${escapeHTML(on ? t('alert_push_on', 'Notifications on') : t('alert_push_off', 'Notifications off'))}`;
    }

    // On: the alert notifies (the account's choice) and this browser gets them. Off it asks when clicked.
    function pushShown(alert) {
        return Boolean(alert.push) && state.browserOn;
    }

    function redrawPush() {
        if (!alertsOnScreen()) return;
        renderList();
        const open = state.alerts.find(alert => alert.id === state.selectedId);
        if (open) drawPush(state.container.querySelector('#alert-push-btn'), pushShown(open));
    }

    async function refreshBrowserOn() {
        const on = window.FindlePush ? (await window.FindlePush.browserState()) === 'on' : false;
        if (on === state.browserOn) return;
        state.browserOn = on;
        redrawPush();
    }

    function bindPush(button, alert) {
        if (!button) return;
        drawPush(button, pushShown(alert));
        button.addEventListener('click', async () => {
            const want = !pushShown(alert);
            button.disabled = true;
            const result = await window.FindlePush.setAlert(alert.id, want);
            button.disabled = false;
            if (!result.ok) {
                const text = window.FindlePush.reasonText(result.reason);
                if (text) toast(text, 'error');
                return;
            }
            alert.push = want;
            if (want) state.browserOn = true;
            drawPush(button, pushShown(alert));
        });
    }

    // What an offer of browser notifications came to (push.js offer): turned on now — said so, and a first
    // notification shows they arrive; impossible in this browser — said once; refused or closed — nothing more
    function pushAnswer(result) {
        if (!result) return;
        if (result.ok) {
            if (!result.asked) return;
            state.browserOn = true;
            redrawPush();
            toast(t('push_on', 'Notifications are on in this browser.'), 'success');
            window.FindlePush.sendTest();
            return;
        }
        if (result.reason === 'blocked') return;
        const text = window.FindlePush.reasonText(result.reason);
        if (text) toast(text, 'error');
    }

    // The choice changed (Settings, an alert's switch, this browser turned on): every alert's flag follows it
    document.addEventListener('findle-push-change', () => {
        if (!window.FindlePush) return;
        state.alerts.forEach(alert => { alert.push = window.FindlePush.alertEnabled(alert.id); });
        redrawPush();
        refreshBrowserOn();
    });

    function bindDelete(button, alert) {
        let armed = false;
        button.addEventListener('click', async () => {
            if (!armed) {
                armed = true;
                button.classList.add('confirm');
                button.innerHTML = `<i class="fa-regular fa-trash-can"></i> ${escapeHTML(t('delete_alert_confirm', 'Delete this alert?'))}`;
                setTimeout(() => {
                    if (!armed) return;
                    armed = false;
                    button.classList.remove('confirm');
                    button.innerHTML = `<i class="fa-regular fa-trash-can"></i> ${escapeHTML(t('delete', 'Delete'))}`;
                }, 4000);
                return;
            }
            armed = false;
            button.disabled = true;
            const res = await request('DELETE', `/api/alerts/${alert.id}/`);
            if (!res.ok) {
                button.disabled = false;
                toast(res.data.message || t('alert_save_failed', 'Could not save the alert.'), 'error');
                return;
            }
            state.selectedId = null;
            // A phone shows one pane: the alert is gone, so go back to the list.
            const page = state.container.querySelector('.alerts-page-container');
            if (page) page.classList.remove('mobile-detail-active');
            await loadAlerts(null);
        });
    }

    function bindEdit(detail, alert) {
        const input = detail.querySelector('#alert-prompt-input');
        const button = detail.querySelector('#edit-alert-prompt-btn');
        const errorBox = detail.querySelector('#alert-edit-error');
        let editing = false;
        const save = async () => {
            const query = input.value.trim();
            if (!query || query === alert.query) {
                input.value = alert.query;
                stop();
                return;
            }
            button.disabled = true;
            const res = await request('PATCH', `/api/alerts/${alert.id}/`, { query });
            button.disabled = false;
            if (!res.ok) {
                errorBox.textContent = res.data.message || t('alert_save_failed', 'Could not save the alert.');
                errorBox.hidden = false;
                input.focus();
                return;
            }
            replaceAlert(res.data.alert);
        };
        const stop = () => {
            editing = false;
            input.setAttribute('readonly', 'true');
            input.classList.remove('editing');
            button.innerHTML = '<i class="fa-solid fa-pen"></i>';
        };
        button.addEventListener('click', () => {
            if (!editing) {
                editing = true;
                errorBox.hidden = true;
                input.removeAttribute('readonly');
                input.classList.add('editing');
                input.focus();
                button.innerHTML = '<i class="fa-solid fa-check"></i>';
            } else {
                save();
            }
        });
        input.addEventListener('keydown', (event) => {
            if (event.key === 'Enter' && editing) save();
            if (event.key === 'Escape' && editing) {
                input.value = alert.query;
                errorBox.hidden = true;
                stop();
            }
        });
    }

    function replaceAlert(updated) {
        if (!updated) return;
        const index = state.alerts.findIndex(item => item.id === updated.id);
        if (index >= 0) state.alerts[index] = updated;
        renderList();
        selectAlert(updated.id);
    }

    async function update(alert, changes) {
        const res = await request('PATCH', `/api/alerts/${alert.id}/`, changes);
        if (!res.ok) {
            toast(res.data.message || t('alert_save_failed', 'Could not save the alert.'), 'error');
            return;
        }
        replaceAlert(res.data.alert);
    }

    function searchNow(query) {
        const input = document.getElementById('user-input');
        const tabAll = document.getElementById('tab-all');
        if (input) {
            input.value = query;
            input.dispatchEvent(new Event('input', { bubbles: true }));
        }
        if (tabAll) tabAll.click();
        const send = document.getElementById('send-btn');
        if (send) setTimeout(() => send.click(), 0);
    }

    function matchesText(alert) {
        return `<i class="fa-regular fa-bell"></i> ${escapeHTML(t('alert_matches', 'Matches'))}: ${escapeHTML(alert.matches || 0)}`;
    }

    // One listing's card; an unread one is watched until it has been on screen (read on sight)
    function cardFor(item, arrived) {
        const build = window.FindleCards && window.FindleCards.buildGridCard;
        const wrapper = document.createElement('div');
        wrapper.className = 'alert-card' + (item.seen ? '' : ' unseen') + (arrived ? ' arrived' : '');
        wrapper.dataset.matchId = item.id;
        wrapper.dataset.alertId = item.alert_id;
        wrapper.innerHTML = (build ? build(item.card) : `<div class="sr-grid-card">${escapeHTML(item.card.title)}</div>`) +
            `<div class="alert-card-meta">${item.seen ? '' : `<span class="alert-new-dot">${escapeHTML(t('alert_new', 'New'))}</span>`}
             <span>${escapeHTML(formatDate(item.matched_at))}</span></div>`;
        if (!item.seen) watchUnseen(wrapper);
        return wrapper;
    }

    // A card already in the grid (the first page and a refresh can overlap right after an alert opens)
    function shown(grid, item) {
        return !!grid.querySelector(`[data-match-id="${Number(item.id) || 0}"]`);
    }

    async function loadNotifications(alert, before) {
        const grid = state.container.querySelector('#alert-cards');
        const empty = state.container.querySelector('#alert-cards-empty');
        const more = state.container.querySelector('#alert-load-more');
        if (!grid) return;
        const params = new URLSearchParams({ alert_id: alert.id, limit: PAGE });
        if (before) params.set('before', before);
        const res = await request('GET', `/api/alerts/notifications/?${params}`);
        if (state.selectedId !== alert.id) return;            // another alert was opened meanwhile
        if (!res.ok) {
            empty.hidden = false;
            empty.textContent = res.data.message || t('alerts_unavailable', 'Alerts are unavailable right now. Try again later.');
            return;
        }
        const items = res.data.items || [];
        items.forEach(item => { if (!shown(grid, item)) grid.appendChild(cardFor(item, false)); });
        if (!before) state.newestId = Math.max(state.newestId, ...items.map(item => Number(item.id) || 0));
        empty.hidden = grid.children.length > 0;
        more.hidden = !res.data.next_before;
        more.onclick = () => {
            more.hidden = true;
            loadNotifications(alert, res.data.next_before);
        };
        if (!more.hidden) watchMore(more);
    }

    // Listings matched since the open alert was drawn go on top, newest first, without a reload
    async function loadNewer(alert) {
        const grid = state.container.querySelector('#alert-cards');
        if (!grid) return;
        const params = new URLSearchParams({ alert_id: alert.id, limit: PAGE });
        const res = await request('GET', `/api/alerts/notifications/?${params}`);
        if (!res.ok || state.selectedId !== alert.id || !grid.isConnected) return;
        const fresh = (res.data.items || []).filter(item => Number(item.id) > state.newestId && !shown(grid, item));
        if (!fresh.length) return;
        // Newest first in the answer: inserted from the oldest, the newest ends up at the very top
        fresh.slice().reverse().forEach(item => grid.prepend(cardFor(item, true)));
        state.newestId = Math.max(state.newestId, ...fresh.map(item => Number(item.id) || 0));
        const empty = state.container.querySelector('#alert-cards-empty');
        if (empty) empty.hidden = true;
    }

    // While the tab is on screen: the list (its numbers, last match) and the open alert's new listings. The open
    // alert's pane is not drawn again, so a description being edited or the scroll position stays.
    async function refreshAlerts() {
        if (state.refreshing) return;
        state.refreshing = true;
        try {
            const res = await request('GET', '/api/alerts/');
            if (!res.ok || !alertsOnScreen()) return;
            const before = new Map(state.alerts.map(alert => [alert.id, alert]));
            state.alerts = res.data.alerts || [];
            setBadge(res.data.unread || 0);
            renderList();
            const open = state.alerts.find(alert => alert.id === state.selectedId);
            if (!open) return;
            const matches = state.container.querySelector('#alert-matches');
            if (matches) matches.innerHTML = matchesText(open);
            const was = before.get(open.id);
            if (!was || Number(open.matches || 0) > Number(was.matches || 0) || open.last_match_at !== was.last_match_at) {
                await loadNewer(open);
            }
        } finally {
            state.refreshing = false;
        }
    }

    async function render(container, prefill) {
        if (!container) return;
        state.container = container;
        if (window.isAuthenticated !== true) {
            container.innerHTML = `
                <div class="alerts-page-container"><div class="alerts-empty-full">
                    <div class="alerts-empty-icon-wrapper"><i class="fa-regular fa-bell"></i></div>
                    <h3>${escapeHTML(t('alerts_sign_in', 'Sign in to use alerts'))}</h3>
                </div></div>`;
            return;
        }
        // Opening the tab asks for browser notifications, once per browser (push.js offer): the click on the tab
        // lets a browser show the question. Whether this browser has them decides the bells.
        if (window.FindlePush) window.FindlePush.offer({ once: true }).then(pushAnswer);
        refreshBrowserOn();
        forgetSight();
        layout(container, prefill);
        // Coming to the tab opens no alert: the list shows, and the user picks one. An alert asked for from
        // outside (open() below) opens, on a phone straight in its own pane.
        const wanted = state.pendingOpen;
        state.pendingOpen = null;
        state.selectedId = null;
        await loadAlerts(wanted);
        if (wanted && state.selectedId === wanted) {
            const page = container.querySelector('.alerts-page-container');
            if (page) page.classList.add('mobile-detail-active');
        }
        if (state.pollStarted) schedule(LIVE_MS);
    }

    // Opens one alert from outside the tab: a clicked browser notification (push.js) or a /?alert=ID link
    async function open(alertId) {
        alertId = Number(alertId);
        if (!alertId || window.isAuthenticated !== true) return;
        if (alertsOnScreen()) {
            await loadAlerts(alertId);
            const page = state.container.querySelector('.alerts-page-container');
            if (page && state.selectedId === alertId) page.classList.add('mobile-detail-active');
            return;
        }
        state.pendingOpen = alertId;
        const tab = [document.getElementById('tab-alert'), document.getElementById('landing-tab-alert')]
            .find(element => element && element.getClientRects().length);
        if (tab) tab.click();
    }

    // A notification opened in a new window comes as /?alert=ID: the link is taken off, so a reload does not reopen it
    function openFromLink() {
        const params = new URLSearchParams(location.search);
        const alertId = Number(params.get('alert'));
        if (!alertId) return;
        params.delete('alert');
        const rest = params.toString();
        history.replaceState(history.state, '', location.pathname + (rest ? `?${rest}` : '') + location.hash);
        open(alertId);
    }

    window.FindleAlerts = { create, render, refreshBadge, setBadge, open };

    function start() {
        startPolling();
        // After the page's other scripts have set up the tabs (their DOMContentLoaded handlers run first)
        setTimeout(openFromLink, 0);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', start);
    } else {
        start();
    }
})();
