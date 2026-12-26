// sw.js — الـ service worker بتاع لَمّة كورة
// شغلتُه: يستقبل الإشعارات ويظهرها، ويفتح التطبيق لما المستخدم يدوس على الإشعار.

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', event => {
  let data = {};

  if (event.data) {
    try {
      data = event.data.json();
    } catch (error) {
      data = { body: event.data.text() };
    }
  }

  const title = data.title || 'لَمّة كورة';

  const options = {
    body: data.body || 'الماتش قرب يبدأ!',
    icon: './icon.png',
    badge: './icon.png',
    dir: 'rtl',
    lang: 'ar',
    data: {
      url: data.url || './'
    }
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();

  const target = new URL(
    (event.notification.data && event.notification.data.url) || './',
    self.registration.scope
  ).href;

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
      for (const client of list) {
        if (client.url === target || client.url.indexOf(target) === 0) {
          return client.focus();
        }
      }
      return self.clients.openWindow(target);
    })
  );
});
