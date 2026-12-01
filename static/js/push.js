/* Browser notifications for alerts (Web Push).
 *
 * The server pushes each alert's new listings (chat/push.py, every minute), with Findle closed too. This file turns
 * them on in this browser — the permission, the /sw.js service worker, the push subscription — and keeps the user's
 * choice: all alerts, none, or one by one. window.FindlePush is used by alerts.js (the switch on each alert and in
 * the new-alert form) and drives the Settings dialog's "Browser notifications" block.
 */
(function () {
    'use strict';

    const t = (key, fallback) => (window.t ? window.t(key, fallback) : fallback);

    function csrfToken() {
        const match = document.cookie.match(/(?:^|;\s*)csrftoken=([^;]+)/);
        return match ? decodeURIComponent(match[1]) : '';
    }

    async function request(method, url, body) {
        const headers = { 'Accept': 'application/json', 'X-CSRFToken': csrfToken() };
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        try {
            const res = await fetch(url, {
                method, headers, credentials: 'same-origin',
                body: body !== undefined ? JSON.stringify(body) : undefined,
            });
            let data = {};
            try { data = await res.json(); } catch (e) { data = {}; }
            return { ok: res.ok, status: res.status, data: data || {} };
        } catch (e) {
            return { ok: false, status: 0, data: {} };
        }
    }

    const state = { config: null, loading: null };

    // iPhone and iPad have push only for a site added to the Home Screen; there PushManager is missing
    function supported() {
        return window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
    }

    function config(force) {
        if (window.isAuthenticated !== true) return Promise.resolve(null);
        if (state.config && !force) return Promise.resolve(state.config);
        if (!state.loading || force) {
            state.loading = request('GET', '/api/push/').then(res => {
                state.config = res.ok ? res.data : null;
                state.loading = null;
                return state.config;
            });
        }
        return state.loading;
    }

    async function registration() {
        if (!supported()) return null;
        try {
            return await navigator.serviceWorker.register('/sw.js');
        } catch (e) {
            return null;
        }
    }

    async function subscription() {
        const reg = await registration();
        return reg ? reg.pushManager.getSubscription() : null;
    }

    function keyBytes(base64url) {
        const base64 = (base64url + '='.repeat((4 - base64url.length % 4) % 4)).replace(/-/g, '+').replace(/_/g, '/');
        return Uint8Array.from(atob(base64), char => char.charCodeAt(0));
    }

    /* This browser: 'on' | 'off' | 'blocked' (the user said no) | 'unsupported' | 'unavailable' (no key on the server) */
    async function browserState() {
        if (!supported()) return 'unsupported';
        const cfg = await config();
        if (!cfg || !cfg.available) return 'unavailable';
        if (Notification.permission === 'denied') return 'blocked';
        const sub = await subscription();
        return sub && Notification.permission === 'granted' ? 'on' : 'off';
    }

    /* Turns notifications on in this browser: asks for permission (call it from a click), subscribes and tells the
     * server. { ok } or { ok: false, reason } — the reasons are browserState()'s. */
    async function enableBrowser() {
        if (!supported()) return { ok: false, reason: 'unsupported' };
        const cfg = await config();
        if (!cfg || !cfg.available || !cfg.public_key) return { ok: false, reason: 'unavailable' };
        let permission = Notification.permission;
        if (permission === 'default') permission = await Notification.requestPermission();
        if (permission !== 'granted') return { ok: false, reason: 'blocked' };
        const reg = await registration();
        if (!reg) return { ok: false, reason: 'failed' };
        try {
            let sub = await reg.pushManager.getSubscription();
            if (!sub) {
                sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(cfg.public_key) });
            }
            const res = await request('POST', '/api/push/subscription/', sub.toJSON());
            if (!res.ok) return { ok: false, reason: 'failed' };
            remember(res.data);
            return { ok: true };
        } catch (e) {
            return { ok: false, reason: 'failed' };
        }
    }

    function reasonText(reason) {
        const texts = {
            unsupported: t('push_unsupported', 'This browser cannot show notifications. On an iPhone, add Findle to the Home Screen first.'),
            unavailable: t('push_unavailable', 'Browser notifications are not set up on the server yet.'),
            blocked: t('push_blocked', 'Notifications are blocked for Findle in this browser. Allow them in the browser\'s site settings.'),
            failed: t('push_failed', 'Could not turn notifications on. Try again.'),
        };
        return texts[reason] || texts.failed;
    }

    // The server's answer is the choice now; the Settings block and alerts.js redraw from it
    function remember(data) {
        if (!data || !data.mode) return;
        state.config = Object.assign({}, state.config || {}, { mode: data.mode, enabled_alerts: data.enabled_alerts || [] });
        document.dispatchEvent(new CustomEvent('findle-push-change', { detail: state.config }));
    }

    function alertEnabled(alertId) {
        const cfg = state.config;
        if (!cfg) return false;
        if (cfg.mode === 'all') return true;
        if (cfg.mode === 'none') return false;
        return (cfg.enabled_alerts || []).map(Number).includes(Number(alertId));
    }

    /* Settings: 'all' turns this browser on first (it is meant to start now); 'manual' and 'none' only save */
    async function setMode(mode) {
        if (mode === 'all') {
            const on = await enableBrowser();
            if (!on.ok) return on;
        }
        const res = await request('POST', '/api/push/mode/', { mode });
        if (!res.ok) return { ok: false, reason: 'failed' };
        remember(res.data);
        return { ok: true };
    }

    /* One alert's switch; turning one on turns this browser on too */
    async function setAlert(alertId, enabled) {
        if (enabled) {
            const on = await enableBrowser();
            if (!on.ok) return on;
        }
        const res = await request('POST', `/api/push/alerts/${alertId}/`, { enabled });
        if (!res.ok) return { ok: false, reason: 'failed' };
        remember(res.data);
        return { ok: true };
    }

    /* ── Settings dialog: "Browser notifications" ─────────────────────── */

    function initSettings() {
        const box = document.getElementById('push-settings');
        if (!box) return;
        if (window.isAuthenticated !== true) {
            box.hidden = true;
            return;
        }
        const status = box.querySelector('#push-status');
        const enableBtn = box.querySelector('#push-enable-btn');
        const testBtn = box.querySelector('#push-test-btn');
        const message = box.querySelector('#push-message');
        const radios = box.querySelectorAll('input[name="push-mode"]');
        const say = (text, kind) => {
            message.textContent = text || '';
            message.dataset.kind = kind || '';
            message.hidden = !text;
        };
        const statusTexts = {
            on: t('push_on', 'Notifications are on in this browser.'),
            off: t('push_off', 'Notifications are off in this browser.'),
        };

        async function draw() {
            const [cfg, browser] = await Promise.all([config(true), browserState()]);
            radios.forEach(radio => {
                radio.checked = Boolean(cfg) && radio.value === cfg.mode;
                radio.disabled = !cfg || !cfg.available;
            });
            status.textContent = statusTexts[browser] || reasonText(browser);
            status.dataset.state = browser;
            enableBtn.hidden = browser !== 'off';
            testBtn.hidden = browser !== 'on';
        }

        radios.forEach(radio => radio.addEventListener('change', async () => {
            say('');
            const result = await setMode(radio.value);
            if (!result.ok) say(reasonText(result.reason), 'error');
            draw();
        }));
        enableBtn.addEventListener('click', async () => {
            say('');
            const result = await enableBrowser();
            if (!result.ok) say(reasonText(result.reason), 'error');
            draw();
        });
        testBtn.addEventListener('click', async () => {
            testBtn.disabled = true;
            const res = await request('POST', '/api/push/test/');
            testBtn.disabled = false;
            say(res.ok ? t('push_test_sent', 'Sent. It should appear in a few seconds.') : (res.data.message || reasonText('failed')),
                res.ok ? 'ok' : 'error');
        });
        document.addEventListener('findle-push-change', draw);
        // The dialog opens from the profile menu: draw what is true now
        document.querySelectorAll('.btn-settings').forEach(btn => btn.addEventListener('click', () => {
            say('');
            draw();
        }));
        draw();
    }

    window.FindlePush = { supported, config, browserState, enableBrowser, setMode, setAlert, alertEnabled, reasonText };

    // A notification clicked while a Findle tab is open: the service worker asks this tab to open the alert
    if ('serviceWorker' in navigator) {
        navigator.serviceWorker.addEventListener('message', (event) => {
            const data = event.data || {};
            if (data.type === 'findle-open-alert' && window.FindleAlerts && window.FindleAlerts.open) {
                window.FindleAlerts.open(Number(data.alertId));
            }
        });
    }

    function start() {
        initSettings();
        config();       // early, so a click asks for permission at once (a browser allows that only right after one)
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', start);
    } else {
        start();
    }
})();
