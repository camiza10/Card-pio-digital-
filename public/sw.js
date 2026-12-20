/* ARGON 4 — NEON MISSÃO 17.1: SERVICE WORKER REAL DE WEB PUSH (VAPID) */
self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  let data = {
    title: 'Novo Pedido — Forno Nobre Pizzaria',
    body: 'Um novo pedido chegou no painel administrativo.',
    url: '/#admin-orders',
    order_id: null
  };
  if (event.data) {
    try {
      const parsed = event.data.json();
      if (parsed && typeof parsed === 'object') {
        data = { ...data, ...parsed };
      }
    } catch {
      try {
        data.body = event.data.text();
      } catch {
        // fallback padrão
      }
    }
  }

  const tag = data.order_id ? `argon4-order-${data.order_id}` : `argon4-order-${Date.now()}`;
  event.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      tag,
      renotify: false,
      requireInteraction: true,
      data: { url: data.url || '/#admin-orders', order_id: data.order_id || null }
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (clientsList) => {
      for (const client of clientsList) {
        if ('focus' in client) {
          await client.focus();
          client.postMessage({ type: 'ARGON4_OPEN_ADMIN_ORDERS', order_id: event.notification?.data?.order_id || null });
          return;
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow('/#admin-orders');
      }
      return undefined;
    })
  );
});

// A inscrição só volta ao banco em uma página autenticada com CSRF.
self.addEventListener('pushsubscriptionchange', event=>{
  event.waitUntil(self.clients.matchAll({type:'window',includeUncontrolled:true}).then(pages=>{
    for (const page of pages) page.postMessage({type:'ARGON4_PUSH_CHANGED'});
  }));
});
