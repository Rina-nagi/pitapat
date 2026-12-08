export function takeNotificationWindow(browser = globalThis.window) {
  if (!browser) return null;
  const params = new URLSearchParams(browser.location.hash.slice(1));
  if (params.has('pair') || params.has('order') || params.has('ask') || !params.has('window')) return null;
  const id = params.get('window'); params.delete('window');
  browser.history.replaceState(browser.history.state, '', browser.location.pathname + browser.location.search + (params.size ? `#${params}` : ''));
  return id || null;
}

export function takeNotificationOrder(browser = globalThis.window) {
  if (!browser) return null;
  const params = new URLSearchParams(browser.location.hash.slice(1));
  if (params.has('pair') || !params.has('order')) return null;
  const id = params.get('order'); params.delete('order'); params.delete('window');
  browser.history.replaceState(browser.history.state, '', browser.location.pathname + browser.location.search + (params.size ? `#${params}` : ''));
  return id || null;
}

export function takeNotificationAsk(browser = globalThis.window) {
  if (!browser) return null;
  const params = new URLSearchParams(browser.location.hash.slice(1));
  if (params.has('pair') || !params.has('ask')) return null;
  const id = params.get('ask'); params.delete('ask'); params.delete('window');
  browser.history.replaceState(browser.history.state, '', browser.location.pathname + browser.location.search + (params.size ? `#${params}` : ''));
  return id || null;
}

export function listenNotificationWindow(onWindow, browser = globalThis.window, onOrder, onAsk) {
  if (!browser) return () => {};
  const changed = () => {
    const order = onOrder && takeNotificationOrder(browser);
    const ask = !order && onAsk && takeNotificationAsk(browser);
    if (order) onOrder(order);
    else if (ask) onAsk(ask);
    else { const id = takeNotificationWindow(browser); if (id) onWindow(id); }
  };
  const receive = event => {
    const order = event.data?.type === 'phone-notification-order', ask = event.data?.type === 'phone-notification-ask';
    const receiveTarget = order ? onOrder : ask ? onAsk : event.data?.type === 'phone-notification-window' ? onWindow : null;
    const port = event.ports?.[0], id = order ? event.data?.orderId : ask ? event.data?.askId : event.data?.windowId;
    if (!port || !receiveTarget || event.origin !== browser.location.origin || event.source?.scriptURL !== `${browser.location.origin}/m/push-worker.js` || typeof id !== 'string' || !id) return;
    const accepted = !new URLSearchParams(browser.location.hash.slice(1)).has('pair');
    if (accepted) receiveTarget(id);
    port.postMessage({ accepted }); port.close();
  };
  browser.addEventListener('hashchange', changed);
  browser.navigator?.serviceWorker?.addEventListener?.('message', receive);
  return () => { browser.removeEventListener('hashchange', changed); browser.navigator?.serviceWorker?.removeEventListener?.('message', receive); };
}
