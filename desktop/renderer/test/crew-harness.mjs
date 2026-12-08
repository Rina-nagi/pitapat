import assert from 'node:assert/strict';
import { act, evaluateTogether, mountHook } from './dom-harness.mjs';
import { deviceStreamOpening, deviceWorld } from './device-backend-fixture.mjs';
import { phoneApiRoute } from '../src/phoneApiRoute.js';

const [{ default: useCrew }, { createDeviceSource }, { createDeviceClient }, { createWebDeviceSource, phoneStorageKey }] = evaluateTogether('useCrew.js', 'deviceSource.js', 'deviceClient.js', '../mobile/webDeviceSource.js');
const turns = async () => { for (let i = 0; i < 80; i++) await Promise.resolve(); };
const feedPath = '/api/agents/events', groupPath = '/api/group/events';
const timed = new WeakSet();

// Mounts the real useCrew on the real device source and device client; only the bridge and fetch are fake.
// The room feed's hello carries the feed's current seq; `reset` says whether the next hello cuts the replay, and `seq` moves the feed on while it is down, so that hello owes a replay up to it.
// `holdGroup` / `holdFeed` keep that stream's first connection waiting until `openGroup()` / `openFeed()`, for what the hook shows before it is connected; the phone asks for the same streams under its versioned routes.
// `refuseFeed()` makes the room feed's next connection attempt fail the way a lost network does;
// `holdNextFeed()` keeps its next connection attempt waiting until `openFeed()`, so the feed stays down meanwhile.
// `mobile` mounts the phone's way in: the web device source for the home backend, whose client has no desktop bridge; `page('hidden' | 'visible')` is how that phone goes offline and back.
// The phone learns its capabilities from the home backend's /healthz, which reports none unless the test gives `device.capabilities`.
// `unmount()` unmounts the hook in the middle of a test; `sequence()` is the seq of the last numbered frame the feed sent.
export async function crewHarness(t, { device = {}, active = null, reply, bridge, holdGroup = false, holdFeed = false, mobile = false } = {}) {
  const feed = { server: 'fixture-local', seq: 0, reset: true };
  const opening = (id, route) => route.startsWith('/api/agents/events') ? [{ type: 'hello', server: feed.server, seq: feed.seq, reset: feed.reset }] : deviceStreamOpening(id, route);
  // useCrew reads the attachment limits on every mount; an older backend without the route answers 404. A test's own reply comes first.
  const withMountReads = async request => (await reply?.(request)) || (request.route === '/api/attachments/limits' ? Response.json({ error: 'HTTP 404' }, { status: 404 }) : undefined);
  const id = mobile ? 'home' : 'local', feedRoute = `${id}:${feedPath}`, groupRoute = `${id}:${groupPath}`;
  const world = deviceWorld({ devices: [{ id, name: id, kind: mobile ? 'web' : 'local', state: 'ready', enabled: true, capabilities: ['agent-live-feed'], ...device }], mobile, reply: withMountReads, bridge, opening });
  let source, hook, refused = false;
  const gates = new Map([[groupPath, holdGroup], [feedPath, holdFeed]].filter(([, hold]) => hold).map(([path]) => [path, Promise.withResolvers()]));
  // Like a real fetch, a held request rejects with its signal's reason once cancelled and never reaches the backend.
  const held = (gate, url, options) => new Promise((resolve, reject) => {
    const { signal } = options, cancel = () => reject(signal.reason);
    if (signal?.aborted) return cancel();
    signal?.addEventListener('abort', cancel, { once: true });
    gate.promise.then(() => { signal?.removeEventListener('abort', cancel); if (!signal?.aborted) resolve(world.fetch(url, options)); });
  });
  const fetch = (url, options) => {
    const sent = options?.headers?.Accept === 'text/event-stream' ? new URL(url).pathname : null;
    const path = [feedPath, groupPath].find(value => sent === value || sent === phoneApiRoute(value)) ?? sent;
    if (path === feedPath && refused) { refused = false; return Promise.reject(new TypeError('fetch failed')); }
    if (mobile && device.capabilities && new URL(url).pathname === '/healthz') return world.fetch(url, options).then(async response => Response.json({ ...await response.json(), capabilities: device.capabilities }));
    return gates.has(path) ? held(gates.get(path), url, options) : world.fetch(url, options);
  };
  const clients = [];
  let visibility = 'visible';
  t.after(async () => {
    await hook?.unmount(); for (const value of clients) value.dispose(); source?.dispose();
    if (mobile) { localStorage.removeItem(phoneStorageKey); delete document.visibilityState; }
    assert.deepEqual(world.unexpected, [], 'every request useCrew made has a fixture reply');
  });
  if (!timed.has(t)) { timed.add(t); t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] }); }
  if (mobile) {
    localStorage.setItem(phoneStorageKey, `fixture-${id}`);
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
    source = createWebDeviceSource(window, fetch);
    await source.start();
  } else {
    source = createDeviceSource(world.bridge);
    await source.ready;
  }
  const nextClient = () => { const value = createDeviceClient(source, id, fetch); clients.push(value); return value; };
  hook = await mountHook(props => useCrew(props.client, props.active), { client: nextClient(), active });
  // A rejected step still lets React commit what it queued before the rejection; act skips that flush when its callback throws.
  const run = async fn => { let value, failure; await act(async () => { try { value = await fn?.(); } catch (error) { failure = { error }; } await turns(); }); if (failure) throw failure.error; return value; };
  await run();
  const stream = () => world.streams.get(feedRoute), group = () => world.streams.get(groupRoute);
  const open = path => run(() => { const gate = gates.get(path); gates.delete(path); gate.resolve(); });
  return { world, requests: world.requests,
    crew: () => hook.current,
    client: () => clients.at(-1),
    renders: () => hook.renders,
    run,
    call: fn => run(() => fn(hook.current)),
    activate: next => run(() => hook.rerender({ active: next })),
    replaceClient: () => run(() => hook.rerender({ client: nextClient() })),
    tick: ms => run(() => t.mock.timers.tick(ms)),
    poll() { return this.tick(5000); },
    roster: change => run(() => world.roster(world.devices().map(value => ({ ...value, ...change })))),
    page: state => run(() => { visibility = state; document.dispatchEvent(new Event('visibilitychange')); }),
    async unmount() { await hook.unmount(); return run(); },
    sequence: () => feed.seq,
    event(event, windowId = 'one') { feed.seq += 1; return run(() => stream().send({ ...event, windowId, seq: feed.seq }, String(feed.seq))); },
    // A frame exactly as given, for the frames the feed sends without a new seq (turn, stale, a repeated seq).
    frame: (event, eventId) => run(() => stream().send(event, eventId)),
    drop(reason = 'fixture drop') { return run(() => stream().fail(reason)); },
    reconnect({ reset, seq = feed.seq }) { feed.reset = reset; feed.seq = seq; return this.tick(750); },
    openFeed: () => open(feedPath),
    refuseFeed() { refused = true; },
    holdNextFeed() { gates.set(feedPath, Promise.withResolvers()); },
    openGroup: () => open(groupPath),
    groupEvent: event => run(() => group().send(event)),
    groupDrop: (reason = 'fixture group drop') => run(() => group().fail(reason)),
    groupReconnect() { return this.tick(750); },
  };
}
