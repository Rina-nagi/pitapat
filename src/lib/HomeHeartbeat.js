const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { selectMouseWindow } = require('./mouse-window-target');
const { sendResumeRound } = require('./resume-round');

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const PLACEHOLDERS = new Set(['time', 'sinceBeat', 'sinceDm', 'id']);
const STALE_MS = 10 * 60 * 1000;

function pad(value) { return String(value).padStart(2, '0'); }

function parsePlaceholder(raw) {
  const parts = raw.split('|');
  const key = parts[0];
  const fallback = parts.length === 2 ? parts[1] : undefined;
  if (parts.length > 2 || !PLACEHOLDERS.has(key)) throw new Error('invalid placeholder');
  if (fallback !== undefined && !['sinceBeat', 'sinceDm'].includes(key)) {
    throw new Error('invalid placeholder fallback');
  }
  if (fallback !== undefined && !fallback.trim()) throw new Error('empty placeholder fallback');
  return { key, fallback };
}

function hourSlot(now) {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}`;
}

function formatTime(now) {
  return `${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())} ${WEEKDAYS[now.getDay()]}`;
}

function formatGap(timestamp, now) {
  if (!timestamp) return '还没记录过';
  const elapsed = now.getTime() - Date.parse(timestamp);
  if (!Number.isFinite(elapsed) || elapsed < 0) return '时间戳坏了';
  const minutes = Math.floor(elapsed / 60000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  if (hours < 24) return remainder ? `${hours} 小时 ${remainder} 分` : `${hours} 小时`;
  const days = Math.floor(hours / 24);
  const remainderHours = hours % 24;
  return remainderHours ? `${days} 天 ${remainderHours} 小时` : `${days} 天`;
}

function conditionMatches(condition, now) {
  if (condition === '周日') return now.getDay() === 0;
  if (condition === '深夜') return now.getHours() >= 23 || now.getHours() < 5;
  if (condition === '清晨') return now.getHours() >= 5 && now.getHours() < 8;
  return true;
}

function renderTemplate(template, now, id, lastBeat, lastDm) {
  const values = {
    time: formatTime(now),
    sinceBeat: formatGap(lastBeat, now),
    sinceDm: formatGap(lastDm, now),
    id,
  };
  const missing = { sinceBeat: !lastBeat, sinceDm: !lastDm };
  return template.split('\n').filter(line => {
    const match = line.match(/^\[([^\]]+)\]/);
    return !match || conditionMatches(match[1], now);
  }).map(line => line.replace(/^\[(?:周日|深夜|清晨)\]/, '')
    .replace(/\{([^{}]+)\}/g, (_, raw) => {
      const { key, fallback } = parsePlaceholder(raw);
      return fallback !== undefined && missing[key] ? fallback : values[key];
    })).join('\n');
}

function emptyState() {
  return { slots: {}, pending: {}, lastBeat: {}, lastDm: {} };
}

function validState(state) {
  return state && typeof state === 'object' && !Array.isArray(state)
    && state.slots && typeof state.slots === 'object' && !Array.isArray(state.slots)
    && state.pending && typeof state.pending === 'object' && !Array.isArray(state.pending)
    && state.lastBeat && typeof state.lastBeat === 'object' && !Array.isArray(state.lastBeat)
    && state.lastDm && typeof state.lastDm === 'object' && !Array.isArray(state.lastDm)
    && Object.values(state.pending).every(item => item && typeof item === 'object'
      && (item.windowId === undefined || typeof item.windowId === 'string')
      && typeof item.slot === 'string' && typeof item.queuedAt === 'string'
      && typeof item.message === 'string' && Number.isFinite(Date.parse(item.queuedAt)));
}

class HomeHeartbeat {
  constructor({ config, manager, delivery, directory, say = () => {}, now = () => new Date(), intervalMs = 60_000, staleMs = STALE_MS }) {
    this.config = config;
    this.manager = manager;
    this.delivery = delivery;
    this.directory = directory;
    this.now = now;
    this.intervalMs = intervalMs;
    this.staleMs = staleMs;
    this.say = say;
    this.active = false;
    this.selected = new Set();
    this.timer = null;
    this.state = emptyState();
    this.stateFile = config?.stateFile || path.join(directory, 'home-heartbeat-state.json');
    if (config?.enabled) this.state = this._load();
    else if (config?.reason) this.say('warn', `心跳未启用：${config.reason}`, { kind: 'home-heartbeat' });
  }

  start() {
    if (this.active || !this.config?.enabled) return;
    this.active = true;
    this.tick();
    this.timer = setInterval(() => this.tick(), this.intervalMs);
    this.timer.unref?.();
  }

  destroy() {
    this.active = false;
    clearInterval(this.timer);
    this.timer = null;
  }

  status() {
    return {
      enabled: Boolean(this.config?.enabled),
      schedule: this.config?.enabled ? this.config.schedule : {},
    };
  }

  cancelMouse(target) {
    if (!this.state.pending[target]) return;
    const pending = { ...this.state.pending };
    delete pending[target];
    const next = { ...this.state, pending };
    this._save(next);
    this.state = next;
  }

  recordDmStart(target, startedAt = this.now().toISOString()) {
    if (!this.config?.enabled || !this.config.schedule[target]) return;
    const next = { ...this.state, lastDm: { ...this.state.lastDm, [target]: startedAt } };
    this._save(next);
    this.state = next;
  }

  tick() {
    if (!this.active || !this.config?.enabled || this.refreshing) return;
    const refresh = this.manager.deps?.getHomeBridge?.()?.rosterPush?.refresh();
    if (!refresh) return this._tick();
    this.refreshing = refresh.then(() => this._tick()).finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  _tick() {
    if (!this.active || !this.config?.enabled) return;
    try {
      const now = this.now();
      this._expire(now);
      for (const target of Object.keys(this.config.schedule)) {
        if (!this._due(target, now)) continue;
        const window = this._claimed(target);
        if (!window) continue;
        const slot = hourSlot(now);
        if (this.state.slots[target] === slot || this.state.pending[target]?.slot === slot) continue;
        const message = `[心跳] ${renderTemplate(this.config.template, now, target,
          this.state.lastBeat[target], this.state.lastDm[target])}`;
        const next = {
          ...this.state,
          slots: { ...this.state.slots, [target]: slot },
          pending: {
            ...this.state.pending,
            [target]: { slot, queuedAt: now.toISOString(), message, windowId: window.id },
          },
        };
        this._save(next);
        this.state = next;
        this.say('info', `心跳已排入 ${target} ${slot}`, { agent: window.id, kind: 'home-heartbeat' });
      }
      for (const [target, item] of Object.entries(this.state.pending)) {
        if (!this.selected.has(target)) void this._deliver(target, item);
      }
    } catch (error) {
      this.say('error', `心跳排班失败：${error.code || 'unknown_error'}`, { kind: 'home-heartbeat' });
    }
  }

  _due(target, now) { return this.config.schedule[target].includes(now.getHours()); }

  _claimed(target) {
    const windows = this.manager.list().filter(window => (
      window.transport === 'local' && window.workspaceIdentity?.id === target
    ));
    const identity = this.manager.deps?.identity;
    const selected = identity ? identity.pickWindow(windows, this.manager) : selectMouseWindow(windows, this.manager);
    if (windows.length && !selected) this.say('info', `心跳跳过身体：${target}`, { kind: 'home-heartbeat' });
    return selected;
  }

  _eligible(target, window, expectedWindowId = null) {
    if (!window || window.transport !== 'local' || window.workspaceIdentity?.id !== target) return false;
    if (expectedWindowId && window.id !== expectedWindowId) return false;
    let statuses;
    try { statuses = this.manager.status(); }
    catch { return false; }
    const status = statuses[window.id];
    if (!['idle', 'unspawned', 'stopped'].includes(status?.state) || status.queueLength !== 0) return false;
    try { return !this.delivery?.hasPending?.(window.id); }
    catch { return false; }
  }

  _fresh(target, item) {
    if (!this.active || this.state.pending[target] !== item) return { skip: true, reason: 'heartbeat_expired' };
    if (this.now().getTime() - Date.parse(item.queuedAt) >= this.staleMs) {
      return { skip: true, reason: 'heartbeat_expired' };
    }
    const window = this._claimed(target);
    if (item.windowId && window?.id !== item.windowId) {
      return { skip: true, reason: 'heartbeat_claim_changed' };
    }
    return this._eligible(target, window, item.windowId)
      ? null : { skip: true, reason: 'heartbeat_window_busy' };
  }

  _readResume(target, windowId) {
    const item = this.state.pending[target];
    if (!this.active || !item || this._claimed(target)?.id !== windowId
        || (item.windowId && item.windowId !== windowId)) return null;
    return { item, text: item.message, now: this.now().getTime(), expiresAt: Date.parse(item.queuedAt) + this.staleMs };
  }

  async _deliver(target, item) {
    const window = this._claimed(target);
    const opening = { id: window?.id, text: item.message };
    this.selected.add(target);
    try {
      const prepared = window?.side?.collected === true
        ? await this.delivery?.prepareWindow?.(window.id, item.message, {
          kind: 'heartbeat', read: () => this._readResume(target, window.id),
        }) : opening;
      const selected = prepared?.selection?.item || item;
      const recipient = prepared?.id ? this._claimed(target) : null;
      if (recipient && recipient.id === prepared.id && !this._fresh(target, selected)) {
        await this._send(target, selected, recipient, prepared.text);
      }
    } catch (error) {
      this.say('warn', `心跳接回副窗失败，待递保留：${target}（${error.resumeReason || error.code || 'resume_failed'}）`,
        { agent: window?.id, kind: 'home-heartbeat' });
    } finally {
      this.selected.delete(target);
    }
  }

  async _send(target, item, window, text) {
    const windowId = window.id;
    let started = false;
    try {
      const result = await sendResumeRound(this.manager, window, text, {
        showReply: true,
        delivery: 'lifetick',
        caller: 'heartbeat:bridge',
        freshness: () => this._fresh(target, item),
        onStart: () => {
          started = true;
          const next = {
            ...this.state,
            pending: { ...this.state.pending },
            lastBeat: { ...this.state.lastBeat, [target]: this.now().toISOString() },
          };
          delete next.pending[target];
          this._save(next);
          this.state = next;
          this.say('info', `心跳已开始 ${target}`, { agent: windowId, kind: 'home-heartbeat' });
        },
      });
      if (!result?.skipped && !started) this.say('warn', `心跳未开始，待递保留：${target}`, { agent: windowId, kind: 'home-heartbeat' });
    } catch (error) {
      this.say('warn', `心跳投递失败，待递保留：${target}（${error.code || 'send_failed'}）`, { agent: windowId, kind: 'home-heartbeat' });
    }
  }

  _expire(now) {
    const expired = [];
    const pending = { ...this.state.pending };
    for (const [target, item] of Object.entries(this.state.pending)) {
      if (now.getTime() - Date.parse(item.queuedAt) < this.staleMs) continue;
      delete pending[target];
      expired.push(target);
    }
    if (!expired.length) return;
    const next = { ...this.state, pending };
    this._save(next);
    this.state = next;
    for (const target of expired) this.say('info', `心跳待递超过10分钟，已作废：${target}`, { kind: 'home-heartbeat' });
  }

  _load() {
    try {
      if (!fs.existsSync(this.stateFile)) return emptyState();
      const state = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      if (!validState(state)) throw new Error('home_heartbeat_state_unreadable');
      fs.chmodSync(this.stateFile, 0o600);
      return state;
    } catch (error) {
      if (error.code === 'ENOENT') return emptyState();
      throw Object.assign(new Error('home_heartbeat_state_unreadable'), { code: 'home_heartbeat_state_unreadable' });
    }
  }

  _save(state) {
    const temporary = `${this.stateFile}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
      fs.renameSync(temporary, this.stateFile);
      fs.chmodSync(this.stateFile, 0o600);
    } catch (error) {
      try { fs.unlinkSync(temporary); } catch {}
      throw Object.assign(new Error('home_heartbeat_state_write_failed'), { code: 'home_heartbeat_state_write_failed', cause: error });
    }
  }
}

HomeHeartbeat.renderTemplate = renderTemplate;
HomeHeartbeat.hourSlot = hourSlot;
HomeHeartbeat.parsePlaceholder = parsePlaceholder;

module.exports = HomeHeartbeat;
