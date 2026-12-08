'use strict';

const { threadSideWindow } = require('./thread-side-window');

class HomeDeliveryTargets {
  constructor({ manager, dmSent, say }) {
    this.manager = manager;
    this.dmSent = dmSent;
    this.say = say;
  }

  group(record) {
    const mouseGroups = new Map();
    const unaddressed = new Map();
    for (const windowId of record.mouseTargets || []) {
      const window = this.manager.get(windowId);
      const key = window?.workspace || windowId;
      if (!window?.homeIdentity) { if (!unaddressed.has(key)) unaddressed.set(key, windowId); continue; }
      if (!mouseGroups.has(key)) mouseGroups.set(key, []);
      mouseGroups.get(key).push(window);
    }
    for (const [key, windowId] of unaddressed) {
      if (!mouseGroups.has(key)) this.say('warn', `工作区 ${key} 在这台没有带家里地址的窗口，这条 ${record.kind} 没排进待递`, { agent: windowId, kind: 'home-delivery' });
    }
    for (const [key, windows] of mouseGroups) {
      const candidates = windows[0].workspace ? this.manager.list().filter(window => (
        window.workspace === windows[0].workspace && window.homeIdentity
      )) : windows;
      const identity = this.manager.deps?.identity;
      if (identity?.relayFor(windows[0].workspaceIdentity?.id, this.manager)) {
        const selected = identity.pickWindow(candidates.filter(window => !window.side), this.manager);
        mouseGroups.set(key, selected ? [selected] : []);
      } else if (this.manager.activeCompanionWindow?.(candidates)) mouseGroups.set(key, candidates);
    }
    return mouseGroups;
  }

  dmWindow(windows, ask) {
    if (ask) return threadSideWindow(windows, ask.thread);
    const identity = this.manager.deps?.identity;
    if (identity?.relayFor(windows[0]?.workspaceIdentity?.id, this.manager)) {
      return identity.pickWindow(windows.filter(window => !window.side), this.manager);
    }
    const sent = this.dmSent.windowFor(windows);
    if (!sent || sent.side) return sent;
    return this.manager.activeCompanionWindow?.(windows) || sent;
  }

}

module.exports = HomeDeliveryTargets;
