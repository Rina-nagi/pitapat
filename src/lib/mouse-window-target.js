'use strict';

const { MouseRelay } = require('./mouse-relay');

function lastSpokenAt(manager, id) {
  try {
    const sessions = manager?.runtime?.(id)?.listSessions?.().sessions || [];
    return sessions.reduce((latest, session) => {
      const time = Date.parse(session.lastActiveAt);
      return Number.isFinite(time) ? Math.max(latest, time) : latest;
    }, -Infinity);
  } catch { return -Infinity; }
}

function selectMouseWindow(windows, manager, { awakeOnly = false } = {}) {
  const main = windows.find(window => !window.side);
  if (main) return manager?.activeCompanionWindow?.(windows) || main;
  const candidates = windows.filter(window => window.side && (!awakeOnly || window.side.collected !== true));
  let selected = null;
  let selectedAt = -Infinity;
  for (const window of candidates) {
    const activeAt = lastSpokenAt(manager, window.id);
    if (activeAt >= selectedAt) {
      selected = window;
      selectedAt = activeAt;
    }
  }
  return selected;
}

function newest(windows, values) {
  let selected = null;
  let selectedAt = -Infinity;
  for (const window of windows) {
    const value = values instanceof Map ? values.get(window.id)
      : values && Object.hasOwn(values, window.id) ? values[window.id] : undefined;
    const at = Date.parse(value);
    if (Number.isFinite(at) && at > selectedAt) {
      selected = window;
      selectedAt = at;
    }
  }
  return selected;
}

class MouseWindowTarget {
  constructor({ mouseBodies, store }) {
    this.bodies = mouseBodies;
    this.relay = store ? new MouseRelay(mouseBodies, store) : null;
  }

  relayFor(mouse, manager) {
    const bridge = manager?.deps?.getHomeBridge?.();
    return bridge?.config?.kind === 'mousecrew' ? bridge.rosterPush?.relayFor(mouse)
      : this.relay?.enabled(mouse) ? { active: this.relay.active(mouse), expired: false } : null;
  }

  originalStatus(window, manager) {
    if (!window) return null;
    const mouse = window.workspaceIdentity?.id;
    const bridge = manager?.deps?.getHomeBridge?.();
    const member = bridge?.config?.kind === 'mousecrew';
    const relay = this.relayFor(mouse, manager);
    if (relay && !window.side) {
      const device = window.bridged ? window.bridgedDevice : member ? bridge.rosterDevice() : null;
      const address = member ? window.homeIdentity?.id : window.id;
      return !relay.expired && relay.active.device === device
        && (relay.active.windowId === null || relay.active.windowId === address);
    }
    return this.registeredOriginStatus(window, manager);
  }

  registeredOriginStatus(window, manager) {
    const mouse = window.workspaceIdentity?.id;
    const bridge = manager?.deps?.getHomeBridge?.();
    const member = bridge?.config?.kind === 'mousecrew';
    const origin = member ? bridge.connected && bridge.rosterPush?.originFor(mouse) : this.bodies?.registration(mouse)?.origin;
    if (!origin) return null;
    const device = window.bridged ? window.bridgedDevice : member ? bridge.rosterDevice() : null;
    if (!member && device !== null && !this.bodies.view().contains(mouse, device)) return null;
    return origin.device === device && (device !== null || window.workspace === origin.workspaceId);
  }

  pickWindow(candidates, manager, { activity, companion, awakeOnly } = {}) {
    const windows = candidates.filter(window => this.originalStatus(window, manager) !== false);
    if (!windows.length) return null;
    if (!activity || companion) return selectMouseWindow(windows, manager, { awakeOnly });
    return newest(windows, activity.spoken) || newest(windows, activity.group)
      || newest(windows, activity.direct) || windows[0];
  }
}

module.exports = { MouseWindowTarget, lastSpokenAt, selectMouseWindow };
