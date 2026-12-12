import { createRequire } from 'node:module';

const { createApiV1 } = createRequire(import.meta.url)('../../../src/lib/api-v1.js');
const apiV1 = createApiV1();

export function internalRoute(method, path) {
  const req = { method, url: path };
  let passed = false;
  apiV1(req, { status() { return this; }, json() {} }, () => { passed = true; });
  return passed ? req.url : null;
}

export function deviceBackendData(ids, sideWindows = {}) {
  return new Map(ids.map(id => [id, { history: [], group: [], extraWorkspaces: [], approvals: [], sideWindow: sideWindows[id] || null, meetings: [{ id: 'same', topic: `${id} meeting`, requester: 'x', members: ['x'], status: 'pending' }] }]));
}

export function assertDeviceCredential(id, options) {
  if (options.headers?.Authorization !== `Bearer fixture-${id}`) throw Error('wrong device credential');
}

// Same picks as the backend's side-window reads: no query is the default list, `ids` / `thread` pick rows, `collected=1` pages one workspace.
function sideWindowsPicked(sides, search) {
  const query = new URLSearchParams(search), keys = [...new Set(query.keys())];
  if (!keys.length) return null;
  if (keys.length === 1 && keys[0] === 'ids') { const ids = query.get('ids').split(','); return { sides: sides.filter(side => ids.includes(side.id)) }; }
  if (keys.length === 1 && keys[0] === 'thread') { const threads = query.getAll('thread'); return { sides: sides.filter(side => threads.includes(side.side?.parentThread) || threads.includes(side.side?.branch)) }; }
  if (query.get('collected') === '1' && keys.every(key => ['collected', 'workspace', 'cursor'].includes(key))) return { sides: sides.filter(side => side.workspace === query.get('workspace') && side.side?.collected === true), nextCursor: null };
  return undefined;
}

export async function deviceBackendReply({ id, route, search = '', options, state, localAndRemote = false, names = {}, statuses = {}, userNotifications = {} }) {
  assertDeviceCredential(id, options);
  const method = options.method || 'GET';
  let value;
  if (route === '/api/profile') value = { name: 'Fixture user', version: 'fixture-profile-1', avatarRevision: null };
  else if (route === '/api/agents/status') value = state.archived ? {} : { x: { state: 'idle', transport: 'local', approvals: state.approvals, ...statuses[id] } };
  else if (route === '/api/user-notifications') value = { notifications: typeof userNotifications[id] === 'function' ? await userNotifications[id]() : userNotifications[id] || [] };
  else if (route === '/api/agents/x' && method === 'PATCH') { state.name = JSON.parse(options.body).displayName; value = { ok: true }; }
  else if (route === '/api/agents/x/archive' && method === 'POST') { state.archived = true; value = { path: `/fixture/${id}/archive/x` }; }
  else if (route.endsWith('/avatar') && method === 'PUT') { state.avatar = options.body; value = { ok: true }; }
  else if (route.endsWith('/avatar')) return state.avatar ? new Response(state.avatar, { headers: { 'Content-Type': 'image/png' } }) : new Response(null, { status: 404 });
  else if (route.endsWith('/seat')) value = { displayName: state.name || names[id] || `${id} window`, runner: 'exec', ...(localAndRemote ? { workDir: '/fixture/desk' } : {}) };
  else if (route === '/api/agent/x/turn') value = { server: `fixture-${id}`, seq: 0, turn: null };
  else if (route === '/api/agent/x/history') value = { messages: state.history };
  else if (route === '/api/group/history') value = { messages: state.group };
  else if (route.endsWith('/todo')) value = { items: [] };
  else if (route === '/api/agents/x/sessions') value = { sessions: [] };
  else if (route === '/api/agent/x/rounds') value = { rounds: [], next: null };
  else if (route === '/api/agents/x/rounds') value = { rounds: [] };
  else if (route.endsWith('/background-tasks')) value = { sessionId: null, updatedAt: null, tasks: [] };
  else if (route === '/api/orders') value = [{ id: 'same', title: `${id} order`, status: 'draft' }];
  else if (route === '/api/workspaces' && method === 'POST') { const workspace = { id: 'created', ...JSON.parse(options.body), windows: [] }; state.extraWorkspaces.push(workspace); value = { workspace }; }
  else if (route === '/api/workspaces') value = { workspaces: [{ id: 'desk', displayName: id, windows: state.archived ? [] : ['x'] }, ...state.extraWorkspaces] };
  else if (route === '/api/workspaces/desk/memory') value = { entries: [] };
  else if (route === '/api/side-windows' && state.sideWindow?.listError) return Response.json({ error: state.sideWindow.listError }, { status: state.sideWindow.listStatus || 500 });
  else if (route === '/api/side-windows') {
    const sides = state.sideWindow ? [{ id: 'x', displayName: state.sideWindow.displayName || state.name || names[id] || `${id} window`, workspace: 'desk', mouseName: state.sideWindow.mouseName, side: state.sideWindow.side }] : [];
    const picked = sideWindowsPicked(sides, search);
    if (picked === undefined) return Response.json({ error: `fixture does not read /api/side-windows${search}` }, { status: 404 });
    const collected = sides.filter(side => side.side?.collected === true).length;
    value = picked || { sides, queued: state.sideWindow?.queued ?? [], workspaces: [{ workspace: 'desk', limit: state.sideWindow?.limit ?? 3, awake: state.sideWindow && !collected ? 1 : 0, archive: false, collectedCount: collected }] };
  }
  else if (route === '/api/agent/x/chat' && method === 'POST') {
    if (state.sideWindow?.chatError) return Response.json({ error: state.sideWindow.chatError.message, code: state.sideWindow.chatError.code }, { status: state.sideWindow.chatError.status || 409 });
    value = { ok: true };
  }
  else if (route === '/api/side-windows/x/resume' && method === 'POST') {
    if (state.sideWindow?.resumeError) return Response.json({ error: state.sideWindow.resumeError.message, code: state.sideWindow.resumeError.code }, { status: state.sideWindow.resumeError.status || 409 });
    state.sideWindow = { ...state.sideWindow, side: { ...state.sideWindow.side, collected: false } }; value = { ok: true, id: 'x', resumed: true };
  }
  else if (route === '/api/login/providers') value = state.loginProviders || { pi: { available: true }, providers: [{ id: 'deepseek', name: `${id} DeepSeek`, authTypes: ['api_key'], loggedIn: false }] };
  else if (route === '/api/login/relogin' && method === 'POST') { const body = JSON.parse(options.body); state.reloginStarts = [...(state.reloginStarts || []), body]; value = { loginId: `${id}-relogin-1` }; }
  else if (route === '/api/login' && method === 'POST') { const body = JSON.parse(options.body); state.loginStarts = [...(state.loginStarts || []), body]; value = state.loginStartReply ? state.loginStartReply(body) : { loginId: `${id}-login-1` }; }
  else if (route === '/api/login/state') value = state.loginState || { active: null, last: null, links: [] };
  else if (route.startsWith('/api/login/prompts/') && method === 'POST') { state.loginAnswers = [...(state.loginAnswers || []), { id: route.split('/').at(-1), value: JSON.parse(options.body).value }]; value = { ok: true }; }
  else if (route.startsWith('/api/login/prompts/') && method === 'DELETE') { state.loginPromptCancels = [...(state.loginPromptCancels || []), route.split('/').at(-1)]; value = { ok: true }; }
  else if (route.startsWith('/api/login/') && method === 'DELETE') { state.loginCancels = [...(state.loginCancels || []), route.split('/').at(-1)]; value = { ok: true }; }
  else if (route === '/api/login/models') value = { models: [{ id: `${id}-model`, name: `${id} model` }] };
  else if (route === '/api/browser/owner') value = { available: true, owner: id };
  else if (route === '/api/meetings') value = { meetings: [] };
  else if (route === '/api/phone/offers') value = { offers: [] };
  else if (route === '/api/meeting-requests') value = { requests: state.meetings.filter(item => item.status === 'pending') };
  else if (route === '/api/meeting-requests/resolved') value = { requests: state.meetings.filter(item => item.status !== 'pending') };
  else if (route === '/api/home-group') value = { kind: 'standalone' };
  else if (route === '/api/mouse-bodies') value = { mice: [] };
  else if (route === '/api/mouse-copy/candidates') value = { candidates: [] };
  else if (route === '/api/meeting-requests/same/approve') { state.meetings[0] = { ...state.meetings[0], status: 'approved' }; value = { request: state.meetings[0] }; }
  else throw Error(`Unexpected fixture route: ${method} ${route}`);
  return Response.json(value);
}

const streamOpenings = {
  '/api/login/events': () => [{ type: 'login_state', active: null, last: null, links: [] }],
  '/api/agents/events': id => [{ type: 'hello', server: `fixture-${id}`, seq: 0, reset: true }],
  '/api/group/events': () => [{ type: 'connected' }],
  '/api/home-group/events': () => [],
};

export function deviceStreamOpening(id, route) {
  const opening = streamOpenings[route.split('?')[0]];
  if (!opening) throw Error(`Unexpected fixture stream: ${route}`);
  return opening(id);
}

const encoder = new TextEncoder();
const bridgeNoops = ['importConversation', 'installKimiCu', 'navigateBrowser', 'pickLoginDirectory', 'setProfileName', 'setProfileAvatar', 'clearProfileAvatar'];

// The desktop bridge and every device backend behind it, faked at the fetch layer so the renderer's own
// device source, device client and sse.js run unchanged.
export function deviceWorld({ devices: initial, mobile = false, apiVersions = ['v1'], sideWindows = {}, names = {}, statuses = {}, userNotifications = {}, bridge: extraBridge = {}, reply, opening = deviceStreamOpening }) {
  let devices = initial, rosterEvent;
  const ids = devices.map(device => device.id), ports = new Map(ids.map((id, index) => [String(41001 + index), id]));
  const requests = [], connections = [], streams = new Map(), closed = [], bridgeCalls = [], unexpected = [], outsideApiV1 = [], data = deviceBackendData(ids, sideWindows);
  const roster = values => { devices = values; rosterEvent?.(devices); };
  const bridge = {
    ...Object.fromEntries(bridgeNoops.map(name => [name, (...args) => { bridgeCalls.push([name, ...args]); }])),
    openTerminal: async (...args) => { bridgeCalls.push(['openTerminal', ...args]); return { ok: true, value: undefined }; },
    onTerminalEvent: () => () => {},
    openDeviceLoginLink: async (...args) => bridgeCalls.push(['openDeviceLoginLink', ...args]),
    getProfile: async () => ({ name: 'Home', avatar: null }),
    ...extraBridge,
    async retryDevice(id) { bridgeCalls.push(['retryDevice', id]); return { ok: true, value: undefined }; },
    async setDeviceEnabled(id, enabled) { bridgeCalls.push(['setDeviceEnabled', id, enabled]); roster(devices.map(device => device.id === id ? { ...device, enabled, state: enabled ? 'ready' : 'disabled' } : device)); return { ok: true, value: undefined }; },
    listDevices: async () => ({ ok: true, value: devices }),
    onDevicesEvent(fn) { rosterEvent = fn; return () => {}; },
    onOpenVoiceSettings: () => () => {},
    async connection(id) { connections.push(id); return { ok: true, value: { baseUrl: `http://127.0.0.1:${41001 + ids.indexOf(id)}`, token: `fixture-${id}` } }; },
  };
  const idFor = url => mobile ? 'home' : ports.get(new URL(url).port);

  function openStream(id, route, signal) {
    const first = opening(id, route), key = `${id}:${route.split('?')[0]}`;
    let controller;
    const body = new ReadableStream({ start(value) { controller = value; } });
    const stream = {
      route,
      send(event, eventId) { controller.enqueue(encoder.encode(`${eventId === undefined ? '' : `id: ${eventId}\n`}data: ${JSON.stringify(event)}\n\n`)); },
      fail(reason) { controller.error(new Error(reason)); },
    };
    streams.set(key, stream);
    signal?.addEventListener('abort', () => { if (streams.get(key) === stream) { closed.push(key); streams.delete(key); } try { controller.close(); } catch {} });
    queueMicrotask(() => { for (const event of first) stream.send(event); });
    return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
  }

  async function fetch(url, options = {}) {
    const id = idFor(url), sent = new URL(url), method = options.method || 'GET';
    requests.push({ id, route: sent.pathname, url: sent, options });
    if (mobile && sent.pathname === '/healthz') return Response.json({ capabilities: [], ...(apiVersions ? { apiVersions } : {}) });
    const internal = internalRoute(method, sent.pathname + sent.search);
    if (internal === null) { outsideApiV1.push(`${method} ${sent.pathname}`); return Response.json({ error: 'not in api v1' }, { status: 404 }); }
    const target = new URL(internal, sent), route = target.pathname;
    if (options.headers?.Accept === 'text/event-stream') {
      assertDeviceCredential(id, options);
      try { return openStream(id, route + target.search, options.signal); } catch (error) { unexpected.push(error.message); throw error; }
    }
    if (reply) { assertDeviceCredential(id, options); const answer = await reply({ id, route, url: target, options }); if (answer) return answer; }
    return deviceBackendReply({ id, route, search: target.search, options, state: data.get(id), localAndRemote: true, names, statuses, userNotifications }).catch(error => { unexpected.push(error.message); throw error; });
  }

  return { bridge, fetch, requests, connections, streams, closed, bridgeCalls, unexpected, outsideApiV1, data, roster, devices: () => devices };
}
