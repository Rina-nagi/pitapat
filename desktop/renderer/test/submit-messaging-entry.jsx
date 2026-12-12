import React from 'react';
import { createRoot } from 'react-dom/client';
import MobileApp from '../mobile/MobileApp.jsx';

const desktop = location.search === '?desktop';
const seat = { displayName: 'Fixture window', runner: 'pi', workspace: 'desk', capabilities: { slashCommands: true }, transport: 'local' };
const requests = [], responses = [], errors = [];
let state = 'idle', currentLocalSessionId = 'current';
const session = { phase: 'connected', revision: 1 };
const devices = [{ id: desktop ? 'local' : 'home', name: 'Fixture device', kind: desktop ? 'local' : 'web', state: 'ready', enabled: true, capabilities: [] }];
let offers = [];
const listeners = new Set();
const publish = () => listeners.forEach(listener => listener());
const offerAction = action => new Promise((resolve, reject) => {
  requests.push({ path: action });
  responses.push(ok => {
    if (!ok) { reject(new Error('Fixture offer refused')); return; }
    offers = []; publish(); resolve();
  });
});
window.fixtureSource = {
  devices: () => devices, session: () => session, offers: () => offers,
  subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  connection: async () => ({ baseUrl: 'http://127.0.0.1:1', token: 'fixture' }), localBridge: () => ({ onOpenVoiceSettings: () => () => {} }),
  connectOffer: () => offerAction('connect'), dismissOffer: () => offerAction('dismiss'),
};
window.fixture = { requests, errors, respond: ok => responses.shift()(ok),
  offer() { offers = [{ id: 'offer', deviceName: 'Fixture remote' }]; publish(); },
  state(value) { state = value; },
};
window.addEventListener('unhandledrejection', event => errors.push(String(event.reason)));
window.addEventListener('error', event => errors.push(event.message));

const histories = [{ role: 'user', content: 'Earlier prompt', ts: '2026-01-01T00:00:00Z', id: 1 }, { role: 'assistant', content: 'Earlier reply', ts: '2026-01-01T00:00:01Z', id: 2 }];
const sessionRow = (localSessionId, title) => ({ localSessionId, title, runner: 'pi', lastActiveAt: 0 });
window.fetch = async (url, options = {}) => {
  const path = new URL(url).pathname;
  if (path.endsWith('/events')) {
    const signal = options.signal;
    return new Response(new ReadableStream({ start(controller) { signal?.addEventListener('abort', () => controller.close(), { once: true }); } }), { headers: { 'content-type': 'text/event-stream' } });
  }
  if (options.method === 'POST') {
    requests.push({ path, body: JSON.parse(options.body || '{}') });
    return new Promise(resolve => responses.push(ok => {
      if (ok && path.endsWith('/session/switch')) currentLocalSessionId = 'past';
      const status = path.endsWith('/session/switch') ? 409 : 503;
      resolve(ok ? Response.json({ ok: true, removed: { messageIds: [2] } }) : Response.json({ error: 'Fixture write refused' }, { status }));
    }));
  }
  if (path === '/api/agents/status') return Response.json({ one: { ...seat, state } });
  if (path.endsWith('/seat')) return Response.json(seat);
  if (path === '/api/side-windows') return Response.json({ sides: [], workspaces: [] });
  if (path === '/api/workspaces') return Response.json({ workspaces: [{ id: 'desk', displayName: 'Fixture desk', windows: ['one'], workDir: '/fixture' }] });
  if (path === '/api/profile') return Response.json({ name: 'Fixture user', version: '1', avatarRevision: null });
  if (path.endsWith('/history')) return Response.json({ messages: path.includes('/group/') ? [] : histories, older: null });
  if (path.endsWith('/sessions')) return Response.json({ currentLocalSessionId, sessions: [sessionRow('current', 'Current session'), sessionRow('past', 'Past session')], nextCursor: null });
  if (path.endsWith('/avatar')) return new Response(null, { status: 404 });
  if (path === '/api/group/names') return Response.json({ app: '工单群', home: '家里群' });
  return Response.json({ requests: [], meetings: [], items: [], tasks: [], rounds: [], next: null, providers: [], notifications: [], confirmations: [], owners: [], enabled: false });
};

if (desktop) void import('../src/main.jsx').catch(error => errors.push(String(error.stack || error)));
else createRoot(document.getElementById('root')).render(<MobileApp source={window.fixtureSource} />);
