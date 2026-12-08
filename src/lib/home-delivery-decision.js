const HomeGroupSettings = require('./HomeGroupSettings');
const { capabilitiesFor } = require('./runner-capabilities');

class HomeDeliveryDecision {
  constructor({ manager, groupSettings, notice, clearNotice, shellHome = false }) {
    this.manager = manager;
    this.groupSettings = groupSettings;
    this.notice = notice;
    this.clearNotice = clearNotice;
    // The home is a shell: its private conversations can be answered by this
    // machine's turn in progress, while an external home's cannot (its replies never
    // come back here).
    this.shellHome = shellHome;
  }

  _windowEligible(item, status) {
    let config;
    try { config = this.manager.get(item.windowId); }
    catch { this.notice(item.windowId, '窗口状态读取失败，待递保留', item.windowId); return false; }
    if (config?.transport !== 'local' || config.homeIdentity?.id !== item.target
        || !['idle', 'unspawned', 'stopped', 'busy', 'starting', 'waiting_approval'].includes(status?.state)) {
      this.notice(item.windowId, '窗口不在、身份已变或状态不可投，待递保留', item.windowId);
      return false;
    }
    this.clearNotice(item.windowId);
    return true;
  }

  eligible(item, status) {
    if (!this._windowEligible(item, status)) return false;
    if (status.washLocked && item.kind !== 'dm') return false;
    if (['idle', 'unspawned', 'stopped'].includes(status.state) && status.queueLength === 0) return true;
    return Date.now() - Date.parse(item.queuedAt) >= 10 * 60 * 1000;
  }

  _interjectionSupported(item, status) {
    return capabilitiesFor(status.runner, this.manager.get(item.windowId)?.acp?.provider).interjectMode !== 'none' && status.processAlive !== false;
  }

  _interjectionReady(item) {
    try {
      const runtime = this.manager.runtime?.(item.windowId);
      if (typeof runtime?.canInterject !== 'function') return true;
      return runtime.canInterject(item.kind === 'dm'
        ? { source: 'background', caller: 'dm:home' }
        : { source: 'home-group', caller: 'group:bridge' });
    } catch { return false; }
  }

  _groupSettings() {
    try { return this.groupSettings?.get('home') || HomeGroupSettings.DEFAULTS.home; }
    catch { return HomeGroupSettings.DEFAULTS.home; }
  }

  decide(item, status) {
    if (!this._windowEligible(item, status)) return { ready: false, mode: null };
    if (status.washLocked && item.kind !== 'dm') return { ready: false, mode: null };
    if (['idle', 'unspawned', 'stopped'].includes(status.state) && status.queueLength === 0) {
      return { ready: true, mode: 'background' };
    }
    const activeRound = ['busy', 'waiting_approval'].includes(status.state);
    const interjectable = capabilitiesFor(status.runner, this.manager.get(item.windowId)?.acp?.provider).interjectMode !== 'none' && activeRound;
    // A private conversation from a shell home joins a turn that is already
    // replying to that same conversation; whether it is one is the runtime's to
    // answer (it holds the turn's reply destination).
    if (this.shellHome && item.kind === 'dm' && interjectable && !status.washLocked) {
      if (!this._interjectionSupported(item, status) || !this._interjectionReady(item)) {
        return { ready: false, mode: null };
      }
      return { ready: true, mode: 'interject', reason: 'home-dm' };
    }
    const persistentGroup = item.kind === 'group' && this.groupSettings && interjectable;
    if (!persistentGroup) {
      return this.eligible(item, status) ? { ready: true, mode: 'background' } : { ready: false, mode: null };
    }
    if (!this._interjectionSupported(item, status) || !this._interjectionReady(item)) {
      return { ready: false, mode: null };
    }
    const settings = this._groupSettings();
    if (settings.fallbackMinutes === null && !settings.senders.includes(item.sender)) {
      return this.eligible(item, status) ? { ready: true, mode: 'background' } : { ready: false, mode: null };
    }
    const senderListed = settings.senders.includes(item.sender);
    const fallbackDue = settings.fallbackMinutes !== null
      && Date.now() - Date.parse(item.queuedAt) >= settings.fallbackMinutes * 60 * 1000;
    if (senderListed || fallbackDue) {
      return { ready: true, mode: 'interject', reason: senderListed ? 'sender-list' : 'fallback' };
    }
    return { ready: false, mode: null };
  }
}

module.exports = HomeDeliveryDecision;
