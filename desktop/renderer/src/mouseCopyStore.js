const NAME_CACHE_KEY = 'mousecrew.mouseCopy.deviceNames.v1';
const PENDING_POLL_MS = 1500;
const sharedChannels = new Map();

function storage() {
  try { return globalThis.localStorage || null; } catch { return null; }
}

export function readDeviceNameCache() {
  try {
    const raw = storage()?.getItem(NAME_CACHE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function rememberDeviceName(rosterDevice, name) {
  if (!rosterDevice || !name) return;
  const cache = readDeviceNameCache();
  if (cache[rosterDevice] === name) return;
  cache[rosterDevice] = name;
  try { storage()?.setItem(NAME_CACHE_KEY, JSON.stringify(cache)); } catch {}
}

export function clearSharedCandidateChannels() {
  for (const channel of sharedChannels.values()) clearTimeout(channel.timer);
  sharedChannels.clear();
}

export function invalidateCandidates(clientDeviceId) {
  for (const [key, channel] of sharedChannels.entries()) {
    if (clientDeviceId && !key.startsWith(`${clientDeviceId}:`)) continue;
    clearTimeout(channel.timer);
    channel.timer = null;
    if (channel.listeners.size === 0) {
      if (!channel.inFlight) sharedChannels.delete(key);
    } else if (!channel.inFlight) {
      channel.refreshNow?.();
    }
  }
}

export function candidatesRoute(rosterDevice, direction) {
  return `/api/mouse-copy/candidates?${new URLSearchParams({ device: rosterDevice, direction })}`;
}

export function subscribeCandidates({ client, device, direction, onUpdate, pollMs = PENDING_POLL_MS }) {
  const key = `${client.deviceId}:${device}:${direction}`;
  let channel = sharedChannels.get(key);
  if (!channel) {
    channel = {
      key,
      client,
      device,
      direction,
      pollMs,
      listeners: new Set(),
      inFlight: null,
      timer: null,
      state: { status: 'loading', candidates: [], error: '' },
    };
    sharedChannels.set(key, channel);
  }
  channel.client = client;
  channel.pollMs = pollMs;
  channel.listeners.add(onUpdate);
  onUpdate(channel.state);

  const emit = next => {
    channel.state = next;
    for (const listener of channel.listeners) listener(next);
  };

  const cleanupIfIdle = () => {
    if (channel.listeners.size > 0 || channel.inFlight) return;
    clearTimeout(channel.timer);
    channel.timer = null;
    sharedChannels.delete(key);
  };

  const schedulePoll = () => {
    if (channel.timer || channel.listeners.size === 0) return;
    channel.timer = setTimeout(() => {
      channel.timer = null;
      if (channel.listeners.size > 0) void fetchOnce();
      else cleanupIfIdle();
    }, channel.pollMs);
  };

  const fetchOnce = async () => {
    if (channel.inFlight) return channel.inFlight;
    const req = channel.client.api(candidatesRoute(device, direction), { cache: 'no-store' })
      .then(reply => {
        if (reply?.pending === true) {
          emit({ status: 'pending', candidates: [], error: '' });
          schedulePoll();
          return;
        }
        const candidates = Array.isArray(reply?.candidates) ? reply.candidates : [];
        emit({ status: 'ready', candidates, error: '' });
      })
      .catch(error => {
        emit({ status: 'error', candidates: [], error: error?.message || '读不到可复制的工作区清单。' });
      })
      .finally(() => {
        channel.inFlight = null;
        cleanupIfIdle();
      });
    channel.inFlight = req;
    return req;
  };

  channel.refreshNow = () => {
    clearTimeout(channel.timer);
    channel.timer = null;
    if (!channel.inFlight) void fetchOnce();
  };

  if (channel.state.status === 'loading' || channel.state.status === 'error') {
    if (!channel.inFlight) {
      emit({ status: 'loading', candidates: [], error: '' });
      void fetchOnce();
    }
  } else if (channel.state.status === 'pending') {
    if (!channel.inFlight) schedulePoll();
  }

  return {
    refresh() {
      clearTimeout(channel.timer);
      channel.timer = null;
      if (!channel.inFlight) {
        emit({ status: 'loading', candidates: [], error: '' });
        void fetchOnce();
      }
    },
    unsubscribe() {
      channel.listeners.delete(onUpdate);
      if (channel.listeners.size === 0) {
        clearTimeout(channel.timer);
        channel.timer = null;
        cleanupIfIdle();
      }
    },
  };
}

export async function readPeerHomeGroup(client, device, deviceClient, signal) {
  if (!device || device.revoked) return null;
  if (device.state !== 'ready') return { id: device.id, name: device.name, rosterDevice: null, online: false };
  const targetClient = deviceClient?.(device.id);
  if (!targetClient?.api) return null;
  try {
    const info = await targetClient.api('/api/home-group', { cache: 'no-store', signal });
    if (info?.kind === 'mousecrew' && info?.device) {
      rememberDeviceName(info.device, device.name);
      return { id: device.id, name: device.name, rosterDevice: info.device, online: true };
    }
    return { id: device.id, name: device.name, rosterDevice: null, online: true };
  } catch {
    return { id: device.id, name: device.name, rosterDevice: null, online: false };
  }
}

export async function resolveCopyContext({ client, devices = [], deviceClient, targetDeviceId = null, peerNameHint = '', signal }) {
  const selfDevice = client.device?.();
  const selfName = selfDevice?.name || '这台设备';
  let homeGroup = null;
  try {
    homeGroup = await client.api('/api/home-group', { cache: 'no-store', signal });
  } catch {
    homeGroup = null;
  }

  if (homeGroup?.kind === 'mousecrew' && homeGroup?.device) {
    const main = devices.find(item => item.kind === 'link' && item.role === 'main' && !item.revoked);
    const peerName = peerNameHint || main?.name || '主设备';
    return {
      role: 'member',
      selfName,
      selfRosterDevice: homeGroup.device,
      peers: [{ id: main?.id || 'home', name: peerName, rosterDevice: homeGroup.device, online: true }],
      bodies: [],
    };
  }

  const others = devices.filter(item => item.id !== client.deviceId && !item.revoked && (item.kind === 'ssh' || (item.kind === 'link' && item.role === 'member')));
  const checked = await Promise.all(others.map(item => readPeerHomeGroup(client, item, deviceClient, signal)));
  const ready = checked.filter(item => item && item.rosterDevice);
  const peers = targetDeviceId ? ready.filter(item => item.id === targetDeviceId) : ready;
  const pendingTarget = targetDeviceId && !peers.length
    ? { id: targetDeviceId, name: peerNameHint || devices.find(item => item.id === targetDeviceId)?.name || '新设备' }
    : null;

  let bodies = [];
  try {
    const reply = await client.api('/api/mouse-bodies?limit=200', { cache: 'no-store', signal });
    if (Array.isArray(reply?.mice)) bodies = reply.mice;
  } catch {
    bodies = [];
  }

  return {
    role: 'home',
    selfName,
    selfRosterDevice: null,
    peers,
    pendingTarget,
    bodies,
  };
}

export function matchCandidateForWorkspace(candidate, workspace, direction) {
  if (!candidate || !workspace) return false;
  if (direction === 'to_member') return candidate.workspaceId === workspace.id;
  const mouseId = workspace.homeIdentity?.id;
  return (mouseId && candidate.mouse === mouseId) || candidate.mouse === workspace.id;
}

export function computeCopiedDevices({ workspace, role, peers = [], candidateByPeer = {}, bodies = [] }) {
  const names = [];
  const seen = new Set();
  const addName = value => {
    if (!value || seen.has(value)) return;
    seen.add(value);
    names.push(value);
  };

  if (role === 'member') {
    const peer = peers[0];
    if (!peer) return [];
    const sets = candidateByPeer[peer.rosterDevice];
    const toHome = sets?.to_home?.find(item => matchCandidateForWorkspace(item, workspace, 'to_home'));
    const toMember = sets?.to_member?.find(item => workspace.homeIdentity?.id && item.mouse === workspace.homeIdentity.id);
    if (toHome?.state === 'home' || toMember?.state === 'there') addName(peer.name);
    return names;
  }

  const knownRoster = new Map(peers.map(peer => [peer.rosterDevice, peer.name]));
  const nameCache = readDeviceNameCache();
  for (const peer of peers) {
    const list = candidateByPeer[peer.rosterDevice]?.to_member || [];
    const hit = list.find(item => matchCandidateForWorkspace(item, workspace, 'to_member'));
    if (hit?.state === 'there') addName(peer.name);
  }
  const mouseId = workspace?.homeIdentity?.id;
  if (mouseId && Array.isArray(bodies)) {
    const body = bodies.find(item => item.mouse === mouseId);
    for (const entry of body?.devices || []) {
      const deviceId = typeof entry === 'string' ? entry : entry?.device;
      const label = knownRoster.get(deviceId) || nameCache[deviceId];
      if (label) addName(label);
    }
  }
  return names;
}
