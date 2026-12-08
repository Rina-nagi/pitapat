import { apiUrl } from '../src/phoneApiRoute.js';

export function pushEnvironment(browser) {
  if (!(browser.navigator?.standalone === true || browser.matchMedia?.('(display-mode: standalone)').matches)) return 'install';
  if (!browser.isSecureContext || !browser.navigator?.serviceWorker || !browser.PushManager || !browser.Notification) return 'unsupported';
  return 'supported';
}

export function createPhonePush(client, browser = window) {
  const environment = pushEnvironment(browser), listeners = new Set();
  let current = { phase: environment === 'supported' ? 'checking' : environment, enabled: false, busy: false }, operation, started = false, disposed = false, known = false, unsubscribe, poll, refreshPending = false;
  const publish = patch => { if (!disposed) { current = { ...current, ...patch }; known ||= ['on', 'off', 'denied'].includes(current.phase); listeners.forEach(fn => fn()); } };
  const permissionPhase = enabled => browser.Notification.permission === 'denied' ? 'denied' : enabled ? 'on' : 'off';
  const begin = background => {
    const interruptible = operation?.quiet && !background;
    if (disposed || environment !== 'supported' || operation && !interruptible) return null;
    if (interruptible) { operation.superseded = true; operation.controller.abort(); }
    operation = { controller: new AbortController(), quiet: background && known, superseded: false };
    return operation;
  };
  const run = async (action, background) => {
    const mine = begin(background);
    if (!mine) return;
    const { controller } = mine, revision = client.revision();
    const check = () => { if (disposed || controller.signal.aborted || revision !== client.revision()) throw new Error('connection changed'); };
    const timer = browser.setTimeout(() => controller.abort(), 20000);
    const bounded = value => Promise.race([Promise.resolve(value), new Promise((_, reject) => controller.signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }))]);
    const read = async () => { const data = await bounded(client.api('/api/phone/push', { cache: 'no-store', signal: controller.signal })); check(); if (typeof data.enabled !== 'boolean' || typeof data.publicKey !== 'string' || !data.publicKey) throw new Error('invalid push state'); return data; };
    const write = async (method, body) => {
      check(); const config = await bounded(client.connection()); check();
      const response = await bounded(client.fetch(apiUrl(config, '/api/phone/push'), { method, signal: controller.signal, headers: { Authorization: `Bearer ${config.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) }));
      check(); if (response.status !== 204) throw new Error('push write failed');
    };
    const saveSubscription = async (publicKey, savedBefore) => {
      await bounded(browser.navigator.serviceWorker.register('/m/push-worker.js', { scope: '/m/', updateViaCache: 'none' })); check();
      const registration = await bounded(browser.navigator.serviceWorker.ready); check();
      if (registration.scope !== `${browser.location.origin}/m/`) throw new Error('wrong worker scope');
      let subscription = await bounded(registration.pushManager.getSubscription()); check();
      const key = Uint8Array.from(browser.atob(publicKey.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
      if (key.length !== 65 || key[0] !== 4) throw new Error('invalid public key');
      const oldKey = new Uint8Array(subscription?.options.applicationServerKey || []);
      if (subscription && (!savedBefore || oldKey.length !== key.length || !key.every((byte, index) => oldKey[index] === byte))) {
        await bounded(subscription.unsubscribe()); check(); subscription = null;
      }
      if (!subscription) subscription = await bounded(registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })); check();
      const { endpoint, keys } = subscription.toJSON();
      await write('PUT', { subscription: { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } }, contact: browser.location.origin });
    };
    if (!mine.quiet) publish({ busy: true, phase: action === 'read' ? 'checking' : current.phase, errorAction: null });
    try {
      if (action === 'enable') {
        if (browser.Notification.permission === 'denied') { publish({ phase: 'denied' }); return; }
        const permission = browser.Notification.permission === 'granted' ? 'granted' : await bounded(browser.Notification.requestPermission()); check();
        if (permission !== 'granted') { publish({ phase: permission === 'denied' ? 'denied' : 'off' }); return; }
        const data = await read();
        await saveSubscription(data.publicKey, data.enabled);
      } else if (action === 'disable') {
        await write('DELETE');
        const registration = await bounded(browser.navigator.serviceWorker.getRegistration('/m/')); check();
        const subscription = registration && await bounded(registration.pushManager.getSubscription()); check();
        if (subscription) await bounded(subscription.unsubscribe()); check();
      }
      const data = await read();
      if (action === 'enable' && !data.enabled || action === 'disable' && data.enabled) throw new Error('push state not confirmed');
      publish({ enabled: data.enabled, phase: permissionPhase(data.enabled) });
    } catch {
      if (!disposed && !mine.superseded) publish({ phase: 'error', errorAction: action });
    } finally {
      browser.clearTimeout(timer);
      if (operation === mine) { operation = null; if (!mine.quiet) publish({ busy: false }); }
      if (refreshPending && !disposed) { refreshPending = false; void refresh(); }
    }
  };
  const refresh = () => { if (browser.document.visibilityState !== 'hidden') return run('read', true); };
  const reconnect = () => {
    if (!operation) { void refresh(); return; }
    refreshPending = true; if (operation.quiet) operation.superseded = true; operation.controller.abort();
  };
  return {
    snapshot: () => current,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    start() { if (started) return; started = true; browser.addEventListener('focus', refresh); browser.document.addEventListener('visibilitychange', refresh); unsubscribe = client.subscribe(reconnect); poll = browser.setInterval(refresh, 30000); void refresh(); },
    refresh, retry: () => run('read', false), enable: () => run('enable', false), disable: () => run('disable', false),
    dispose() { disposed = true; operation?.controller.abort(); unsubscribe?.(); browser.clearInterval(poll); browser.removeEventListener('focus', refresh); browser.document.removeEventListener('visibilitychange', refresh); listeners.clear(); },
  };
}
