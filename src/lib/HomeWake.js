const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { parseWakeRequest, hasPendingWake } = require('./sidecar-core');
const { selectMouseWindow } = require('./mouse-window-target');
const HomeWakeFailures = require('./HomeWakeFailures');
const { readWakeSource, removeWakeSource } = require('./home-wake-source');
const { sendResumeRound } = require('./resume-round');

const STALE_MS = 10 * 60 * 1000;
const RETRY_MS = 60 * 1000;
const MAX_SEEN = 500;

function wakeText(item) { return `[拍醒·${item.sender}] ${item.content}`; }
function emptyState() { return { pending: [], seen: [] }; }
function seenKey(agent, key) { return JSON.stringify([agent, key]); }
function validSeenKey(value) {
  if (typeof value !== 'string') return false;
  try {
    const parts = JSON.parse(value);
    return Array.isArray(parts) && parts.length === 2 && typeof parts[0] === 'string' && parts[0].length > 0
      && typeof parts[1] === 'string' && parts[1].startsWith('wake:') && parts[1].length > 5;
  } catch { return false; }
}
function validPending(item) {
  return item && typeof item === 'object' && Object.keys(item).length === 6
    && typeof item.agent === 'string' && item.agent.length > 0 && item.kind === 'wake'
    && typeof item.sender === 'string' && item.sender.length > 0
    && typeof item.content === 'string' && item.content.length > 0 && item.content.length <= 600
    && typeof item.key === 'string' && item.key.startsWith('wake:') && item.key.length > 5
    && typeof item.queuedAt === 'string' && Number.isFinite(Date.parse(item.queuedAt));
}
function validState(state) {
  return state && typeof state === 'object' && !Array.isArray(state) && Object.keys(state).length === 2
    && Array.isArray(state.pending) && Array.isArray(state.seen) && state.seen.length <= MAX_SEEN
    && state.seen.every(validSeenKey) && new Set(state.seen).size === state.seen.length
    && state.pending.every(validPending);
}
class HomeWake {
  constructor({ config, manager, delivery, directory, say = () => {}, now = () => Date.now(),
    intervalMs = 2000, staleMs = STALE_MS }) {
    this.config = config;
    this.manager = manager;
    this.delivery = delivery;
    this.say = say;
    this.now = now;
    this.intervalMs = intervalMs;
    this.staleMs = staleMs;
    this.enabled = Boolean(config?.enabled);
    this.active = false;
    this.timer = null;
    this.selected = new Set();
    this.retryAt = new Map();
    this.failures = new HomeWakeFailures(say);
    this.state = emptyState();
    this.stateFile = config?.stateFile || path.join(directory, 'home-wake-state.json');
    if (this.enabled) {
      try {
        this.state = this._load();
        const dropped = this.state.pending.filter(item => !this.config.ids.includes(item.agent));
        if (dropped.length) {
          const next = { ...this.state, pending: this.state.pending.filter(item => (
            this.config.ids.includes(item.agent)
          )) };
          this._save(next);
          this.state = next;
          for (const item of dropped) this.say('warn',
            `拍醒状态丢弃未配置身份的待递：${item.agent}`, { kind: 'home-wake' });
        }
      } catch (error) {
        this.enabled = false;
        const action = error.code === 'home_wake_state_write_failed' ? '保存' : '读取';
        this.say('warn', `拍醒未启用：home-wake-state.json 无法${action}`, { kind: 'home-wake' });
      }
    } else if (config?.reason) {
      this.say('warn', `拍醒未启用：${config.reason}`, { kind: 'home-wake' });
    }
  }

  start() {
    if (this.active || !this.enabled) return;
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

  status() { return { enabled: this.enabled, ids: this.enabled ? [...this.config.ids] : [] }; }

  tick() {
    if (!this.active || !this.enabled) return;
    this._ingest();
    this._expire();
    const considered = new Set();
    for (const item of this.state.pending) {
      if (this.now() - Date.parse(item.queuedAt) >= this.staleMs) continue;
      if (considered.has(item.agent)) continue;
      considered.add(item.agent);
      const retryKey = seenKey(item.agent, item.key);
      if ((this.retryAt.get(retryKey) || 0) > this.now()) continue;
      this.retryAt.delete(retryKey);
      if (!this.selected.has(item.agent)) void this._deliver(item);
    }
  }

  _identity() { return { normalizeAgentId: name => this._normalize(name) }; }

  _normalize(name) {
    const value = String(name ?? '').trim().toLowerCase();
    for (const id of this.config.ids) if (id.toLowerCase() === value) return id;
    let windows;
    try { windows = this.manager.list(); }
    catch { return String(name ?? '').trim(); }
    for (const window of windows) {
      const identity = window?.workspaceIdentity;
      if (window?.transport !== 'local' || !identity || !this.config.ids.includes(identity.id)) continue;
      const names = [identity.id, identity.name, ...(identity.aliases || [])].filter(Boolean);
      if (names.some(candidate => String(candidate).toLowerCase() === value)) return identity.id;
    }
    return String(name ?? '').trim();
  }

  _ingest() {
    const dir = this.config.dir;
    try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); this.failures.clear('directory:open'); }
    catch (error) {
      const code = error.code || 'open_failed';
      this.failures.report('directory:open', code, 'warn', `拍醒目录无法打开：${code}`);
      return;
    }
    let names;
    try {
      names = fs.readdirSync(dir).filter(name => name.endsWith('.json')).sort();
      this.failures.clear('directory:read');
      this.failures.retainFiles(names);
    } catch (error) {
      const code = error.code || 'read_failed';
      this.failures.report('directory:read', code, 'warn', `拍醒目录无法读取：${code}`);
      return;
    }
    for (const name of names) this._ingestFile(dir, name);
  }

  _ingestFile(dir, name) {
    const file = path.join(dir, name);
    try {
      const raw = readWakeSource(file, name, this.failures);
      if (raw === null) return;
      const request = parseWakeRequest(raw, {
        identity: this._identity(), terminalIds: this.config.ids, defaultSender: '本机',
      });
      if (request.error) {
        if (request.notJson || request.notMine) return;
        const scope = `file:${name}:reject`;
        this.failures.report(scope, this.failures.fileSignature(file, request.error), 'warn',
          `拍醒拒收 ${name}：${request.error}`);
        if (removeWakeSource(file, name, this.failures)) this.failures.clear(scope);
        return;
      }
      const attempted = seenKey(request.agent, request.key);
      if (this.state.seen.includes(attempted)
          || this.state.pending.some(item => item.agent === request.agent && item.key === request.key)) {
        if (removeWakeSource(file, name, this.failures)) {
          this.say('info', `拍醒同身份同 key 已排过，源文件已收走：${request.agent} ${request.key}`,
            { kind: 'home-wake' });
        }
        return;
      }
      const pending = this._pendingBefore(request);
      if (!pending) {
        if (removeWakeSource(file, name, this.failures)) {
          this.say('info', `拍醒并入在队那条：${request.agent} ← ${request.sender}`, { kind: 'home-wake' });
        }
        return;
      }
      const item = {
        agent: request.agent,
        kind: 'wake',
        sender: request.sender,
        content: request.content,
        key: request.key,
        queuedAt: new Date(this.now()).toISOString(),
      };
      const next = { pending: [...pending, item], seen: this._withSeen(request.agent, request.key) };
      if (!this._persist(next, `拍醒入队失败，源文件留待下一拍：${name}`,
        `file:${name}:persist`, file)) return;
      this.state = next;
      if (removeWakeSource(file, name, this.failures)) {
        this.say('info', `拍醒已排入：${request.agent} ← ${request.sender}`, { kind: 'home-wake' });
      }
    } catch (error) {
      const code = error.code || 'process_failed';
      this.failures.report(`file:${name}:process`, this.failures.fileSignature(file, code), 'warn',
        `处理拍醒文件异常，留待下一拍：${name}（${code}）`);
    }
  }

  _pendingBefore({ agent, sender }) {
    const { pending } = this.state;
    if (this.delivery?.hasQueuedSignal?.(this._claimed(agent)?.id, 'wake')) {
      return pending.filter(item => item.agent !== agent);
    }
    return hasPendingWake(agent, sender, pending, this.now(), this.staleMs) ? null : pending;
  }

  _withSeen(agent, key) { return [...this.state.seen, seenKey(agent, key)].slice(-MAX_SEEN); }

  _expire() {
    const now = this.now();
    const expired = this.state.pending.filter(item => now - Date.parse(item.queuedAt) >= this.staleMs);
    if (!expired.length) return;
    const keys = new Set(expired.map(item => seenKey(item.agent, item.key)));
    const next = { ...this.state,
      pending: this.state.pending.filter(item => !keys.has(seenKey(item.agent, item.key))) };
    if (!this._persist(next, '拍醒过期状态保存失败，待递暂时保留', 'state:expire')) return;
    this.state = next;
    for (const key of keys) this.retryAt.delete(key);
    this.failures.clearDeliveries(keys);
    for (const item of expired) {
      this.say('info', `拍醒待递超过10分钟，已作废：${item.agent} ← ${item.sender}`, { kind: 'home-wake' });
    }
  }

  _claimed(agent) {
    let windows;
    try {
      windows = this.manager.list().filter(window => (
        window.transport === 'local' && window.workspaceIdentity?.id === agent
      ));
    } catch { return null; }
    return selectMouseWindow(windows, this.manager);
  }

  _eligible(agent, window, expectedWindowId = null) {
    if (!window || window.transport !== 'local' || window.workspaceIdentity?.id !== agent) return false;
    if (expectedWindowId && window.id !== expectedWindowId) return false;
    let status;
    try { status = this.manager.status()[window.id]; }
    catch { return false; }
    if (!['idle', 'unspawned', 'stopped'].includes(status?.state) || status.queueLength !== 0) return false;
    try { return !this.delivery?.hasPending?.(window.id); }
    catch { return false; }
  }

  _fresh(item, windowId) {
    if (!this.active || !this.state.pending.some(candidate => (
      candidate.agent === item.agent && candidate.key === item.key
    ))) {
      return { skip: true, reason: 'wake_expired' };
    }
    if (this.now() - Date.parse(item.queuedAt) >= this.staleMs) {
      return { skip: true, reason: 'wake_expired' };
    }
    const window = this._claimed(item.agent);
    if (window?.id !== windowId) return { skip: true, reason: 'wake_claim_changed' };
    return this._eligible(item.agent, window, windowId)
      ? null : { skip: true, reason: 'wake_window_busy' };
  }

  _readResume(item, windowId, queued) {
    if (!this.active || this._claimed(item.agent)?.id !== windowId) return null;
    const batch = this.state.pending.filter(candidate => candidate.agent === item.agent
      && (queued || candidate === item));
    const latest = batch.at(-1);
    return latest ? { batch, text: wakeText(latest), now: this.now(),
      expiresAt: Date.parse(latest.queuedAt) + this.staleMs } : null;
  }

  async _prepare(item, window, text) {
    this.selected.add(item.agent);
    try {
      const prepared = await this.delivery?.prepareWindow?.(window.id, text, {
        kind: item.kind, read: queued => this._readResume(item, window.id, queued),
      });
      if (prepared?.id || prepared?.expired) return prepared;
    } catch (error) {
      this.say('warn', `拍醒接回副窗失败，待递保留：${item.agent}（${error.resumeReason || error.code || 'resume_failed'}）`,
        { agent: window.id, kind: 'home-wake' });
    } finally {
      this.selected.delete(item.agent);
    }
    this.retryAt.set(seenKey(item.agent, item.key), this.now() + RETRY_MS);
  }

  async _deliver(item) {
    const window = this._claimed(item.agent);
    if (!window) return;
    const text = wakeText(item);
    const prepared = window.side?.collected === true ? await this._prepare(item, window, text) : { id: window.id, text };
    if (prepared?.id) return this._send(prepared.id, prepared.text, prepared.selection?.batch || [item]);
  }

  async _send(windowId, text, batch) {
    const item = batch.at(-1);
    if (this._fresh(item, windowId)) return;
    this.selected.add(item.agent);
    const retryKey = seenKey(item.agent, item.key);
    const failureScope = `delivery:${retryKey}`;
    let started = false;
    try {
      const result = await sendResumeRound(this.manager, this.manager.get(windowId), text, {
        showReply: true,
        caller: 'wake:bridge',
        freshness: () => this._fresh(item, windowId),
        onStart: () => {
          const deliveries = new Set(batch);
          const next = { ...this.state, pending: this.state.pending.filter(candidate => !deliveries.has(candidate)) };
          this._save(next);
          this.state = next;
          for (const candidate of batch) {
            const key = seenKey(candidate.agent, candidate.key);
            this.retryAt.delete(key);
            this.failures.clear(`delivery:${key}`);
          }
          started = true;
          this.say('info', `拍醒已开始：${item.agent}`, { agent: windowId, kind: 'home-wake' });
        },
      });
      if (!result?.skipped && !started) {
        this.say('warn', `拍醒未开始，待递保留：${item.agent}`, { agent: windowId, kind: 'home-wake' });
      }
    } catch (error) {
      if (error.code === 'home_wake_state_write_failed') this.retryAt.set(retryKey, this.now() + RETRY_MS);
      this.failures.delivery(failureScope, error, item.agent, windowId, started);
    } finally {
      this.selected.delete(item.agent);
    }
  }

  _load() {
    try {
      if (!fs.existsSync(this.stateFile)) return emptyState();
      const state = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      if (!validState(state)) throw new Error('invalid_state');
      fs.chmodSync(this.stateFile, 0o600);
      return state;
    } catch {
      throw Object.assign(new Error('home_wake_state_unreadable'), { code: 'home_wake_state_unreadable' });
    }
  }

  _persist(state, failure, scope, file = null) {
    try { this._save(state); this.failures.clear(scope); return true; } catch (error) {
      this.failures.persist(scope, error, failure, file);
      return false;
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
      throw Object.assign(new Error('home_wake_state_write_failed'), {
        code: 'home_wake_state_write_failed', cause: error,
      });
    }
  }
}

module.exports = HomeWake;
