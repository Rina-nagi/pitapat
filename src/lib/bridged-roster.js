'use strict';

// bridged-roster.js — the home's registry of windows that live on another
// device and reach this group over the bridge. A member backend pushes its
// roster; home holds it in memory only (agents.json never learns it — the
// pushing device owns it, and a reconnect re-pushes the whole set).
//
// A registered window takes the same terminal shape a hand-written pulled
// window has, so dispatch (never pushed), DM queuing (pulled), and presence
// (self-reported) need no new transport. Online means the device pushed its
// roster or reported presence within the last offlineAfterMs; the entries
// stay resolvable while offline — what was sent to them waits for the pull.

const OFFLINE_AFTER_MS = 60 * 1000;
const { validBindingEntry } = require('./device-keys');
const MouseBodies = require('./mouse-bodies');

function entryValid(entry) {
  return validBindingEntry(entry)
    && (entry.kind === 'main' || entry.kind === 'side')
    && (entry.kind !== 'side' || (typeof entry.thread === 'string' && !!entry.thread.trim()))
    && (entry.collected === undefined || typeof entry.collected === 'boolean')
    && (entry.mouseName === undefined || (typeof entry.mouseName === 'string' && !!entry.mouseName.trim()))
    && (entry.mouseAliases === undefined || (Array.isArray(entry.mouseAliases)
      && entry.mouseAliases.every(name => typeof name === 'string' && !!name)));
}

function cfgFor(entry, device, aliasNames, bodies) {
  const mouseNames = aliasNames || [...new Set(
    [entry.mouse, entry.mouseName, ...(entry.mouseAliases || [])].filter(Boolean))];
  const scope = bodies?.scopeFor(entry.mouse, device);
  return {
    id: entry.id,
    displayName: entry.name,
    aliases: mouseNames,
    bridged: true,
    bridgedDevice: device,
    ...(scope ? { conversationScope: scope } : {}),
    transport: 'terminal',
    workspace: null,
    workspaceIdentity: {
      id: entry.mouse,
      // The home judges "called the mouse" vs "called the window" by the mouse's
      // names (same rule as its local mice); a name that lost a clash never
      // reaches the home, so it never lands here either.
      ...(entry.mouseName && mouseNames.includes(entry.mouseName) ? { name: entry.mouseName } : {}),
      aliases: (entry.mouseAliases || []).filter(name => mouseNames.includes(name)),
    },
    ...(entry.kind === 'side'
      ? { side: { parentThread: entry.thread, collected: entry.collected === true } }
      : {}),
  };
}

// Name equivalence follows the resolution this registry feeds into:
// buildIdentity and mentions.js key every name case-insensitively, so a clash
// check that honored case would register a name the group already answers to.
const sameName = MouseBodies.sameName;

// The names a local window answers to at home: its id, display name, aliases,
// and every home identity it carries (its own and its workspace's).
function localNamesOf(cfg) {
  const names = [cfg.id, cfg.displayName, ...(cfg.aliases || [])];
  for (const home of [cfg.homeIdentity, cfg.workspaceIdentity]) {
    if (home) names.push(home.id, home.name, ...(home.aliases || []));
  }
  return names.filter(Boolean);
}

function createBridgedRoster({ manager, identity, workspace, deviceNameForKey, deviceBindings, say = () => {},
  onWindowDropped = () => {}, now = () => Date.now(), offlineAfterMs = OFFLINE_AFTER_MS }) {
  const devices = new Map();
  if (identity.relay) identity.relay.seen = device => devices.get(device)?.lastSeen || 0;

  function registeredIds() {
    const ids = new Set();
    for (const record of devices.values()) for (const id of record.entries.keys()) ids.add(id);
    return ids;
  }

  function localCfgs() {
    return manager.list().filter(cfg => !cfg.bridged);
  }

  // First match wins: an id or a display name of the push against any name a
  // local window (or another device's registered window) answers to.
  function clashWithLocal(entry, device, checkMouse, bodies) {
    for (const cfg of localCfgs()) {
      const hit = MouseBodies.clash(bodies, entry, device, cfg, null, localNamesOf(cfg), checkMouse);
      if (hit !== null) return hit;
    }
    return null;
  }

  function clashWithOtherDevices(entry, device, bodies) {
    for (const [other, record] of devices) {
      if (other === device) continue;
      for (const held of record.entries.values()) {
        const hit = MouseBodies.clash(bodies, entry, device, held, other, [held.id, held.displayName], false);
        if (hit !== null) return hit;
      }
    }
    return null;
  }

  function clashWithinPush(entry, device, accepted, bodies) {
    for (const held of accepted.values()) {
      if (entry.kind === 'main' && !held.side && sameName(entry.mouse, held.workspaceIdentity.id)) {
        if (sameName(entry.id, held.id)) return entry.id;
        continue;
      }
      const hit = MouseBodies.clash(bodies, entry, device, held, device, [held.id, held.displayName], false);
      if (hit !== null) return hit;
    }
    return null;
  }

  // A pushed mouse name that clashes with a local window or another device's
  // registered name does not enter the home's alias set — the entry itself
  // still registers, just without that alias. The name set is the same one
  // localNamesOf builds for local windows: id, display name, aliases, and
  // both identities' names — a mouse alias another device already holds counts.
  function mouseNameClashes(name, entry, device, bodies) {
    for (const cfg of localCfgs()) {
      if (MouseBodies.aliasClashes(bodies, name, entry, device, cfg, null, localNamesOf(cfg))) return true;
    }
    for (const [other, record] of devices) {
      if (other === device) continue;
      for (const held of record.entries.values()) {
        if (MouseBodies.aliasClashes(bodies, name, entry, device, held, other, localNamesOf(held))) return true;
      }
    }
    return false;
  }

  function refresh() {
    const agents = manager.list();
    identity.replace(agents);
    workspace.refresh(agents);
  }

  function clashWithBindings(entry, device, bindings, deviceKeyId, bodies) {
    for (const record of bindings) {
      if (record.id === deviceKeyId) continue;
      for (const held of record.binding?.entries || []) {
        if (MouseBodies.bindingClash(bodies, entry, device, held, record.binding.device) !== null) return held;
      }
    }
    return null;
  }

  function authorizePush(device, deviceKeyId) {
    const bindings = deviceKeyId ? deviceBindings.read() : [];
    const own = bindings.find(record => record.id === deviceKeyId);
    if (deviceKeyId && !own) throw Object.assign(new Error('device key no longer exists'), { statusCode: 403 });
    if (own?.binding && own.binding.device !== device) {
      throw Object.assign(new Error('这把设备钥匙已经绑定另一台号'), { statusCode: 409 });
    }
    if (bindings.some(record => record.id !== deviceKeyId && record.binding?.device === device)) {
      throw Object.assign(new Error('这个台号归另一台设备的钥匙'), { statusCode: 409 });
    }
    return { bindings, own, bodies: deviceBindings?.mouseBodies?.view() };
  }

  function judgePush(device, entries, deviceKeyId, next) {
    const { bindings, own, bodies } = authorizePush(device, deviceKeyId);
    const accepted = [];
    const rejected = [];
    for (const entry of entries) {
      if (!entryValid(entry)) {
        rejected.push({ id: typeof entry?.id === 'string' ? entry.id : null, reason: 'invalid' });
        continue;
      }
      const localClash = clashWithLocal(entry, device, Boolean(deviceKeyId), bodies);
      const bindingClash = clashWithBindings(entry, device, bindings, deviceKeyId, bodies);
      const clash = localClash ?? (bindingClash ? bindingClash.id : null)
        ?? clashWithOtherDevices(entry, device, bodies) ?? clashWithinPush(entry, device, next, bodies);
      if (clash !== null) {
        rejected.push({ id: entry.id, reason: 'taken', clash,
          ...(deviceKeyId ? { detail: localClash !== null ? '和家里本机窗口撞名' : '被其他登记占着' } : {}) });
        continue;
      }
      const aliasNames = [...new Set(
        [entry.mouse, entry.mouseName, ...(entry.mouseAliases || [])].filter(Boolean))]
        .filter(name => !mouseNameClashes(name, entry, device, bodies));
      next.set(entry.id, cfgFor(entry, device, aliasNames, bodies));
      accepted.push(entry.id);
    }
    return { own, accepted, rejected, next };
  }

  function writeEntries(device, deviceKeyId, next) {
    if (deviceKeyId) deviceBindings.write(deviceKeyId, { device, entries: [...next.values()]
      .map(cfg => ({ id: cfg.id, name: cfg.displayName, mouse: cfg.workspaceIdentity.id })) });
  }

  function installEntries(device, next, own) {
    const record = devices.get(device) || { entries: new Map(), lastSeen: 0 };
    let changed = false;
    // Before: what we hold in memory, plus the roster this key last wrote down. After
    // a restart ours is empty, so the file is the only side that still remembers the
    // windows this device had — one it no longer lists was dropped just the same.
    const names = new Map();
    for (const [id, cfg] of record.entries) names.set(id, cfg.displayName);
    for (const held of own?.binding?.entries || []) names.set(held.id, held.name);
    for (const [id, name] of names) {
      // 撤之前先叫一声，名字一起递下去：重启过后内存里没有那扇窗，名字只在盘上那份名册里
      if (next.has(id)) continue;
      onWindowDropped(id, name);
      manager.unregisterBridged(id);
      changed = true;
    }
    for (const [id, cfg] of next) {
      const held = record.entries.get(id);
      if (!held || JSON.stringify(held) !== JSON.stringify(cfg)) {
        manager.unregisterBridged(id);
        manager.registerBridged(cfg);
        changed = true;
      }
    }
    record.entries = next;
    devices.set(device, record);
    if (changed) refresh();
    return record;
  }

  function applyPush(device, entries, deviceKeyId) {
    const { own, accepted, rejected, next } = judgePush(device, entries, deviceKeyId, new Map());
    writeEntries(device, deviceKeyId, next);
    const record = installEntries(device, next, own);
    Object.assign(record, { deviceKeyId, lastSeen: now(), lastPush: structuredClone(entries) });
    const bodies = deviceBindings?.mouseBodies;
    const origins = Object.fromEntries([...new Set([...next.values()].map(cfg => cfg.workspaceIdentity.id))]
      .map(mouse => [mouse, bodies?.view().contains(mouse, device) ? bodies.registration(mouse)?.origin ?? null : null]));
    const relays = Object.fromEntries(Object.keys(origins).filter(mouse => origins[mouse]
      && identity.relay?.enabled(mouse)).map(mouse => [mouse, identity.relay.projection(mouse, manager)]));
    return { accepted, rejected, origins, ...(Object.keys(relays).length ? { relays } : {}) };
  }

  function rejudge(mouse) {
    for (const [device, record] of devices) {
      const entries = record.lastPush.filter(entry => entry?.mouse === mouse);
      if (!entries.length) continue;
      const untouched = new Map([...record.entries].filter(([, cfg]) => cfg.workspaceIdentity.id !== mouse));
      const { own, next } = judgePush(device, entries, record.deviceKeyId, untouched);
      writeEntries(device, record.deviceKeyId, next);
      installEntries(device, next, own);
    }
  }

  function notePresence(id) {
    for (const record of devices.values()) {
      if (record.entries.has(id)) {
        record.lastSeen = now();
        return true;
      }
    }
    return false;
  }

  /** Live presence and residence for each registered entry, computed per device. */
  function statusEntries() {
    const out = new Map();
    for (const [device, record] of devices) {
      const online = now() - record.lastSeen <= offlineAfterMs;
      const name = record.deviceKeyId ? deviceNameForKey(record.deviceKeyId) : null;
      for (const [id, cfg] of record.entries) out.set(id, { online, residence: {
        device, name, mouse: cfg.workspaceIdentity.id, kind: cfg.side ? 'side' : 'main',
        thread: cfg.side?.parentThread || null, collected: cfg.side?.collected === true,
      } });
    }
    return out;
  }

  // The local roster always wins a name. Fired from the manager's local-roster
  // mutations (inside roster commits — the commit's own identity/workspace
  // refresh picks the removal up); the device's next push gets a `taken`.
  function sweepLocal() {
    const dropped = [];
    const bodies = deviceBindings?.mouseBodies?.view();
    for (const [device, record] of devices) {
      for (const [id, cfg] of [...record.entries]) {
        if (clashWithLocal({ id, name: cfg.displayName, mouse: cfg.workspaceIdentity.id }, device, false, bodies) !== null) {
          onWindowDropped(id, cfg.displayName);
          manager.unregisterBridged(id);
          record.entries.delete(id);
          dropped.push(id);
        }
      }
    }
    if (dropped.length) say('warn', `本机名册顶掉 ${dropped.length} 条经桥登记：${dropped.join('、')}`);
    return dropped;
  }

  // 收回一把设备钥匙：那台推上来的登记当场从家里清掉。钥匙已经从库里删了，它下一次推
  // 在门口就是 401；已经过了门、收回才落下的那一推在 applyPush 开头拿到 403。同一扇窗
  // 从别台加入不会再撞它。
  function sweepKey(deviceKeyId) {
    const dropped = [];
    for (const [device, record] of [...devices]) {
      if (record.deviceKeyId !== deviceKeyId) continue;
      for (const [id, cfg] of record.entries) {
        onWindowDropped(id, cfg.displayName);
        manager.unregisterBridged(id);
        dropped.push(id);
      }
      devices.delete(device);
    }
    if (!dropped.length) return dropped;
    refresh();
    say('warn', `收回 ${deviceKeyId} 的钥匙，清掉 ${dropped.length} 条经桥登记：${dropped.join('、')}`);
    return dropped;
  }

  function sweepBody(mouse, device) {
    const record = devices.get(device);
    if (!record) return;
    for (const [id, cfg] of record.entries) {
      if (cfg.workspaceIdentity.id !== mouse) continue;
      onWindowDropped(id, cfg.displayName);
      manager.unregisterBridged(id);
      record.entries.delete(id);
    }
    refresh();
  }

  const offBodies = deviceBindings?.mouseBodies?.onRemoved(sweepBody);
  const offChanges = deviceBindings?.mouseBodies?.onChanged(rejudge);
  manager.on('roster:local', sweepLocal);
  if (typeof deviceBindings?.onRevoked === 'function') deviceBindings.onRevoked(sweepKey);

  return {
    applyPush, notePresence, statusEntries, sweepLocal, sweepKey,
    has: id => registeredIds().has(id),
    detach: () => { manager.off('roster:local', sweepLocal); offBodies?.(); offChanges?.(); },
  };
}

module.exports = { createBridgedRoster, OFFLINE_AFTER_MS, localNamesOf, sameName };
