/* Findle service worker, served as /sw.js (chat/push.py): shows the alert notifications the server pushes (new
 * listings for an alert, even with Findle closed) and opens that alert when one is clicked. */
'use strict';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
    let data = {};
    try {
        data = event.data ? event.data.json() : {};
    } catch (e) {
        data = { body: event.data ? event.data.text() : '' };
    }
    event.waitUntil(self.registration.showNotification(data.title || 'Findle', {
        body: data.body || '',
        icon: data.icon || undefined,
        // One notification per alert: a newer one replaces it and still sounds
        tag: data.tag || undefined,
        renotify: Boolean(data.tag),
        data: { url: data.url || '/', alertId: data.alertId || null },
    }));
});

self.addEventListener('notificationclick', (event) => {
    event.notification.close();
    const info = event.notification.data || {};
    const url = new URL(info.url || '/', self.location.origin).href;
    event.waitUntil((async () => {
        const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        const open = windows.find(client => new URL(client.url).origin === self.location.origin);
        if (open) {
            // A Findle tab is open: it opens the alert itself (static/js/push.js), without a reload
            if (info.alertId) open.postMessage({ type: 'findle-open-alert', alertId: info.alertId });
            return open.focus();
        }
        return self.clients.openWindow(url);
    })());
});
