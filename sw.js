self.addEventListener('push', event => {
  let data = {};

  try {
    data = event.data.json();
  } catch (error) {
    data = {
      title: 'لَمّة كورة',
      body: 'عندك تذكير بخصوص ماتش قريب.'
    };
  }

  event.waitUntil(
    self.registration.showNotification(
      data.title || 'لَمّة كورة',
      {
        body: data.body || 'الماتش قرب يبدأ!',
        icon: './icon.png',
        badge: './icon.png',
        data: {
          url: data.url || './'
        }
      }
    )
  );
});

self.addEventListener('notificationclick', event => {
  event.notification.close();

  event.waitUntil(
    clients.openWindow(
      event.notification.data.url || './'
    )
  );
});