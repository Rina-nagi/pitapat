import { phoneDeviceAddress, phoneDeviceKey, readPhoneDevices, writePhoneDevice, clearPhoneDevices } from './phoneDevices.js';
import { outdatedDeviceDetail, speaksPhoneApi, withApiVersion } from './phoneApiVersion.js';
import { phonePairCode } from './phonePairCode.js';
import { phoneApiRoute } from '../src/phoneApiRoute.js';

export const phoneStorageKey = 'mousecrew.phone.token';
export const phoneHandoffCookie = '__Secure-mousecrew_phone_handoff';
export const removedPhoneMessage = '这台手机已经从电脑上移除了';
export const invalidPairMessage = '这个码用不了了，回电脑上重新扫一次';

export function createWebDeviceSource(browser = window, fetcher = (...args) => fetch(...args)) {
  const origin = browser.location.origin;
  const secure = new URL(origin).protocol === 'https:';
  const standalone = browser.navigator.standalone === true || browser.matchMedia('(display-mode: standalone)').matches;
  const listeners = new Set();
  let token = '', disposed = false, started, pairing, revision = 0, health;
  const direct = new Map(), requests = new Map();
  let offers = [], offerRead, offerPair;
  let session = { phase: 'welcome', message: '', revision, standalone };
  let device = { id: 'home', name: '家这台', baseUrl: origin, kind: 'web', enabled: true, state: 'offline', capabilities: [] };
  const publicDevice = row => ({ id: row.id, name: row.name, baseUrl: row.baseUrl, residenceDevice: row.residenceDevice, kind: 'web', enabled: true, state: browser.document.visibilityState === 'hidden' ? 'offline' : 'ready', capabilities: [] });
  const publish = () => { for (const listener of listeners) listener(); };
  const update = (phase, message = '') => { session = { phase, message, revision, standalone }; publish(); };
  const readHandoff = () => browser.document.cookie.split(';').map(value => value.trim()).find(value => value.startsWith(phoneHandoffCookie + '='))?.slice(phoneHandoffCookie.length + 1);
  const handoff = value => {
    if (!secure) return false;
    browser.document.cookie = `${phoneHandoffCookie}=${encodeURIComponent(value)}; Path=/m/; Secure; SameSite=Strict; Max-Age=${value ? 86400 : 0}`;
    return value ? readHandoff() === encodeURIComponent(value) : !readHandoff();
  };
  const state = value => { device = { ...device, state: value }; publish(); };
  const retry = () => {
    if (disposed || !token || browser.document.visibilityState === 'hidden') return;
    state('ready');
    health?.abort(); health = new AbortController();
    const request = health;
    fetcher(`${origin}/healthz`, { cache: 'no-store', redirect: 'error', signal: request.signal }).then(async response => {
      if (!response.ok) return;
      const data = await response.json();
      if (disposed || request.signal.aborted || !token || !Array.isArray(data.capabilities)) return;
      if (JSON.stringify(device.capabilities) !== JSON.stringify(data.capabilities)) {
        device = { ...device, capabilities: data.capabilities }; publish();
      }
    }).catch(() => {});
  };
  const retryDirect = id => {
    const entry = direct.get(id);
    if (!entry || disposed || !token || browser.document.visibilityState === 'hidden') return;
    entry.device = { ...entry.device, state: entry.device.detail ? 'offline' : 'ready' }; publish();
    requests.get(id)?.abort();
    const request = new AbortController(); requests.set(id, request);
    fetcher(`${entry.row.baseUrl}/healthz`, { cache: 'no-store', redirect: 'error', signal: request.signal }).then(async response => {
      if (!response.ok) throw new Error();
      const data = await response.json();
      if (disposed || request.signal.aborted || direct.get(id) !== entry) return;
      entry.device = withApiVersion(entry.device, data); publish();
    }).catch(() => {
      if (disposed || request.signal.aborted || direct.get(id) !== entry) return;
      entry.device = { ...entry.device, state: 'offline' }; publish();
    });
  };
  const visibility = () => {
    if (!token || disposed) return;
    if (browser.document.visibilityState === 'visible') { retry(); for (const id of direct.keys()) retryDirect(id); void checkOffers(); }
    else {
      health?.abort(); state('offline');
      for (const [id, entry] of direct) { requests.get(id)?.abort(); entry.device = { ...entry.device, state: 'offline' }; }
      publish();
    }
  };
  const unauthorized = (id, usedToken) => {
    if (id !== 'home') {
      const entry = direct.get(id);
      if (!entry || entry.row.token !== usedToken) return;
      requests.get(id)?.abort(); requests.delete(id); direct.delete(id);
      try { browser.localStorage.removeItem(phoneDeviceKey(id)); } catch {}
      update('connected', `${entry.row.name} 已经不认这台手机了`);
      return;
    }
    if (!token || usedToken !== token) return;
    token = ''; revision++; health?.abort();
    for (const request of requests.values()) request.abort();
    requests.clear(); direct.clear(); offers = [];
    try { browser.localStorage.removeItem(phoneStorageKey); handoff(''); clearPhoneDevices(browser.localStorage); } catch {}
    device = { ...device, state: 'offline', capabilities: [] };
    update('welcome', removedPhoneMessage);
  };
  const homeRequest = async (route, options) => {
    const usedToken = token;
    if (!usedToken || disposed) throw new Error('家还没有连上。');
    const response = await fetcher(`${origin}${phoneApiRoute(route)}`, { ...options, redirect: 'error', headers: { Authorization: `Bearer ${usedToken}` } });
    if (response.status === 401) unauthorized('home', usedToken);
    if (disposed || usedToken !== token) throw new Error('家已断开。');
    return response;
  };
  const dismissOffer = async id => {
    const response = await homeRequest(`/api/phone/offers/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (!response.ok && response.status !== 404) throw new Error('暂时删不掉这张卡，回到前台后会再读。');
    offers = offers.filter(offer => offer.id !== id); publish();
  };
  const checkOffers = () => {
    if (disposed || !token || browser.document.visibilityState === 'hidden') return Promise.resolve();
    if (offerRead) return offerRead;
    const homeToken = token;
    offerRead = (async () => {
      try {
        const response = await homeRequest('/api/phone/offers', { cache: 'no-store' });
        if (!response.ok) return;
        const data = await response.json();
        if (disposed || token !== homeToken || !Array.isArray(data.offers)) return;
        offers = data.offers.filter(offer => typeof offer?.id === 'string' && typeof offer.deviceName === 'string' && typeof offer.url === 'string' && typeof offer.code === 'string');
        for (const offer of [...offers]) {
          let address;
          try { address = phoneDeviceAddress(offer.url); } catch { continue; }
          if (address === origin || direct.has(address)) await dismissOffer(offer.id);
        }
        publish();
      } catch {}
    })().finally(() => { offerRead = null; });
    return offerRead;
  };
  const connectOffer = id => {
    if (offerPair) return offerPair;
    const offer = offers.find(offer => offer.id === id), homeToken = token;
    if (!offer || !homeToken || disposed) return Promise.resolve();
    offerPair = (async () => {
      let failure = '这张卡用不了了，回电脑上再点一次';
      try {
        const baseUrl = phoneDeviceAddress(offer.url);
        if (baseUrl === origin || direct.has(baseUrl)) { await dismissOffer(id); return; }
        if (!(Date.parse(offer.expiresAt) > Date.now())) throw new Error();
        if (!await speaksPhoneApi(fetcher, baseUrl)) { failure = `连不上${offer.deviceName}，${outdatedDeviceDetail}`; throw new Error(); }
        const response = await fetcher(`${baseUrl}${phoneApiRoute('/api/phone/pair')}`, { method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: offer.code, name: '' }) });
        if (!response.ok) throw new Error();
        const data = await response.json();
        if (typeof data.token !== 'string' || !data.token) throw new Error();
        if (disposed || token !== homeToken) return;
        failure = '手机存不住这台设备，请允许网站存储后在电脑上重新连接。';
        const row = { id: baseUrl, name: offer.deviceName, baseUrl, token: data.token, residenceDevice: offer.residenceDevice || '' };
        writePhoneDevice(browser.localStorage, row);
        direct.set(row.id, { row, device: publicDevice(row) }); publish(); retryDirect(row.id);
        failure = '设备已连上，但家里的卡暂时删不掉，回到前台后会再读。';
        await dismissOffer(id);
      } catch {
        if (disposed || token !== homeToken) return;
        update('connected', failure);
        try { await dismissOffer(id); } catch {}
      }
    })().finally(() => { offerPair = null; });
    return offerPair;
  };
  const connected = message => { revision++; device = { ...device, state: 'ready' }; update('connected', message); retry(); for (const id of direct.keys()) retryDirect(id); void checkOffers(); };
  const pair = input => {
    if (disposed || token) return Promise.resolve();
    if (pairing) return pairing;
    let code;
    try { code = phonePairCode(input, origin); } catch { update('welcome', invalidPairMessage); return Promise.resolve(); }
    update('pairing');
    pairing = (async () => {
      let failure = invalidPairMessage;
      try {
        browser.localStorage.removeItem(phoneStorageKey); handoff('');
        const response = await fetcher(`${origin}${phoneApiRoute('/api/phone/pair')}`, { method: 'POST', redirect: 'error',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, name: '' }) });
        if (!response.ok) { update('welcome', invalidPairMessage); return; }
        const data = await response.json();
        if (typeof data.token !== 'string' || !data.token) { update('welcome', invalidPairMessage); return; }
        if (disposed) return;
        failure = '手机无法保存配对信息，请允许网站存储后重新扫码。';
        browser.localStorage.setItem(phoneStorageKey, data.token);
        const transferred = !standalone && handoff(data.token);
        token = data.token;
        connected(!standalone && secure ? (transferred ? '可以加到主屏幕了，从主屏幕打开就是这台手机的 Pitapat' : '主屏幕首次打开时，需要粘贴配对链接。') : '');
      } catch { update('welcome', failure); }
    })().finally(() => { pairing = null; });
    return pairing;
  };
  return Object.freeze({ kind: 'web', origin,
    devices: () => [device, ...[...direct.values()].map(entry => entry.device)], session: () => session,
    offers: () => offers, checkOffers, connectOffer, dismissOffer,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    localBridge: () => undefined,
    connection(id) {
      if (!token || disposed) throw new Error('请在电脑上打开 Pitapat 扫码');
      if (id === 'home') return { baseUrl: origin, token };
      const row = direct.get(id)?.row;
      if (!row) throw new Error('设备已从手机上移除。');
      return { baseUrl: row.baseUrl, token: row.token };
    },
    unauthorized, retry: id => id === 'home' ? retry() : retryDirect(id), pair,
    start() {
      if (started) return started;
      started = (async () => {
        const code = new URLSearchParams(browser.location.hash.slice(1)).get('pair');
        if (code !== null) browser.history.replaceState(browser.history.state, '', browser.location.pathname + browser.location.search);
        browser.document.addEventListener('visibilitychange', visibility);
        if (code !== null) { await pair(code); return; }
        try {
          token = browser.localStorage.getItem(phoneStorageKey) || '';
          if (standalone && secure) {
            if (!token) {
              let value = '';
              try { value = decodeURIComponent(readHandoff() || ''); } catch {}
              if (value) { browser.localStorage.setItem(phoneStorageKey, value); token = value; }
            }
            handoff('');
          }
        } catch { update('welcome', '手机暂时读不到配对信息，请允许网站存储后重新扫码。'); return; }
        if (!disposed && token) {
          try { for (const row of readPhoneDevices(browser.localStorage, origin)) direct.set(row.id, { row, device: publicDevice(row) }); } catch {}
          connected('');
        }
      })();
      return started;
    },
    dispose() { disposed = true; token = ''; health?.abort(); for (const request of requests.values()) request.abort(); requests.clear(); direct.clear(); offers = []; listeners.clear(); browser.document.removeEventListener('visibilitychange', visibility); },
  });
}
