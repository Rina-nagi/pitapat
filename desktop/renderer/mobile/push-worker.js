self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('push', event => {
  let message;
  try { message = event.data?.json(); } catch { return; }
  if (!message || !['reply', 'approval', 'login', 'report', 'order_review', 'ask'].includes(message.kind) || typeof message.title !== 'string' || typeof message.body !== 'string') return;
  const order = message.kind === 'order_review', ask = message.kind === 'ask';
  const id = order ? message.orderId : ask ? message.askId : message.windowId;
  if (typeof id !== 'string' || (!id && message.kind !== 'report')) return;
  if (message.kind === 'report' && (typeof message.notificationId !== 'string' || !message.notificationId)) return;
  const tag = order ? `order:${id}` : ask ? `ask:${id}` : message.kind === 'report' ? `report:${message.notificationId}` : `window:${id}`;
  event.waitUntil(self.registration.showNotification(message.title, { body: message.body, tag, data: order ? { kind: message.kind, orderId: id } : ask ? { kind: message.kind, askId: id } : { kind: message.kind, windowId: id } }));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  const kind = event.notification.data?.kind, order = kind === 'order_review', ask = kind === 'ask';
  const id = order ? event.notification.data?.orderId : ask ? event.notification.data?.askId : event.notification.data?.windowId;
  if (typeof id !== 'string' || (!id && kind !== 'report')) return;
  event.waitUntil((async () => {
    const target = new URL('/m/', self.location.origin);
    if (id) target.hash = new URLSearchParams({ [order ? 'order' : ask ? 'ask' : 'window']: id }).toString();
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) {
      const url = new URL(client.url);
      if (url.origin !== target.origin || !['/m/', '/m/index.html'].includes(url.pathname)) continue;
      if (!id) { try { await client.focus(); } catch {} return; }
      const accepted = await new Promise(resolve => {
        const channel = new MessageChannel();
        const finish = value => { clearTimeout(timer); channel.port1.onmessage = null; channel.port1.close(); channel.port2.close(); resolve(value); };
        const timer = setTimeout(() => finish(false), 1000);
        channel.port1.onmessage = event => finish(event.data?.accepted === true);
        try { client.postMessage(order ? { type: 'phone-notification-order', orderId: id } : ask ? { type: 'phone-notification-ask', askId: id } : { type: 'phone-notification-window', windowId: id }, [channel.port2]); } catch { finish(false); }
      });
      if (accepted) { try { await client.focus(); } catch {} return; }
    }
    await self.clients.openWindow(target.href);
  })());
});
