'use strict';

const { list: CATEGORIES, categories, summary } = require('./HubMoveCategories');
const moveMemory = require('./HubMemoryMove');
const moveFormerHome = require('./HubFormerHomeMove');

const REASONS = Object.freeze({
  not_registered: '家里还没有这台设备的那扇窗口，等名册连上后再试',
  no_workspace: '家里那扇窗口还没有工作区',
  import_conflict: '家里已收下的原话发生变化，本机原件没有动',
  count_changed: '本机原话有变化，没有挪开，下一次重新核对',
  count_mismatch: '家里确认的条数对不上，本机原件没有动',
  source_changed: '这台设备的身份发生变化，本机原件没有动',
  invalid_export: '成员没能完整导出原话，本机原件没有动',
  archive_not_ready: '成员的原话库还没准备好',
  row_too_large: '一条原话超过搬迁请求上限，本机原件没有动',
  home_unreachable: '家暂时连不上，本机原件保留着',
  key_failed: '设备没有完成搬迁请求，本机原件保留着',
});

const REFUSED = new Set(['not_registered', 'no_workspace', 'import_conflict']);

function failed(code) {
  throw Object.assign(new Error(code), { code });
}

class HubMove {
  constructor({ selection, devices, request, logger, notify }) {
    Object.assign(this, { selection, devices, request, logger, notify, running: null, generation: 0, attempts: new Map() });
  }

  run() {
    if (this.running) return this.running;
    const generation = this.generation;
    this.running = this._run(generation).catch(() => {
      this.logger('原话搬迁记录暂时写不了，原件保留着，稍后会再试');
    }).finally(() => { this.running = null; });
    return this.running;
  }

  async stop() {
    this.generation += 1;
    await this.running;
    this.attempts.clear();
  }

  retry() {
    this.attempts.clear();
    return this.run();
  }

  _active(homeId, generation) {
    const state = this.selection.snapshot();
    return generation === this.generation && state.homeDeviceId === homeId && !state.transaction;
  }

  _record(deviceId, homeId, generation, status, reason, windows, category = 'archive') {
    if (!this._active(homeId, generation)) return false;
    const configFingerprint = this.selection.snapshot().members[deviceId]?.configFingerprint;
    const progress = this.selection.moveProgress(deviceId);
    const values = progress?.configFingerprint === configFingerprint ? categories(progress) : {};
    const value = { status, reason, ...(status === 'partial' && category === 'archive' ? { windows } : {}) };
    if (JSON.stringify(values[category]) === JSON.stringify(value)) return false;
    values[category] = value;
    this.selection.recordMove(deviceId, { homeDeviceId: homeId, configFingerprint, categories: values,
      ...summary(values), at: new Date().toISOString() });
    this.notify();
    return true;
  }

  _pending(id, homeId, generation, reason, fingerprint) {
    const progress = this.selection.moveProgress(id);
    const values = progress?.configFingerprint === fingerprint ? categories(progress) : {};
    for (const category of CATEGORIES) {
      if (values[category.id]?.status !== 'done')
        this._record(id, homeId, generation, 'pending', reason, undefined, category.id);
    }
  }

  _memoryAttempt(id, homeId, generation) {
    return moveMemory(this, id, homeId, generation);
  }

  _boardAttempt(id, homeId, generation) { return moveFormerHome(this, id, homeId, generation, 'board'); }
  _groupAttempt(id, homeId, generation) { return moveFormerHome(this, id, homeId, generation, 'group'); }
  _custodyAttempt(id, homeId, generation) { return moveFormerHome(this, id, homeId, generation, 'custody'); }

  async _run(generation) {
    const state = this.selection.snapshot(), homeId = state.homeDeviceId;
    if (homeId === null || state.transaction) return;
    const devices = this.devices();
    const home = devices.find(device => device.id === homeId);
    for (const [id, record] of Object.entries(state.members)) {
      if (!this._active(homeId, generation)) return;
      if (id === homeId || record.configFingerprint === null) continue;
      if (record.homeDeviceId !== homeId) {
        this.attempts.delete(id);
        this._pending(id, homeId, generation, 'not_joined', record.configFingerprint);
        continue;
      }
      if (!this.selection.formerHome(id)) {
        for (const category of CATEGORIES.filter(item => item.formerHome))
          this._record(id, homeId, generation, 'done', null, undefined, category.id);
      }
      const progress = this.selection.moveProgress(id);
      if (CATEGORIES.every(category => categories(progress)[category.id]?.status === 'done')
          && progress.configFingerprint === record.configFingerprint) {
        this.attempts.delete(id);
        continue;
      }
      const device = devices.find(item => item.id === id);
      if (home?.state !== 'ready' || device?.state !== 'ready' || record.needsRestart) {
        this.attempts.delete(id);
        this._pending(id, homeId, generation, 'device_offline', record.configFingerprint);
        continue;
      }
      const key = JSON.stringify([homeId, record.configFingerprint, device.homeBridge?.connected]);
      const previous = this.attempts.get(id);
      if (previous?.key === key && Date.now() < previous.retryAt) continue;
      const attempt = { key, delay: previous?.key === key ? Math.min(previous.delay * 2, 30 * 60000) : 60000, retryAt: Infinity };
      this.attempts.set(id, attempt);
      await this._categories(id, homeId, generation, attempt, record.configFingerprint);
    }
  }

  async _categories(id, homeId, generation, attempt, fingerprint) {
    for (const category of CATEGORIES) {
      const progress = this.selection.moveProgress(id);
      if (progress?.configFingerprint === fingerprint && categories(progress)[category.id]?.status === 'done') continue;
      if (!this._active(homeId, generation)) return;
      await this[category.method](id, homeId, generation);
    }
    const values = categories(this.selection.moveProgress(id));
    if (CATEGORIES.every(category => values[category.id]?.status === 'done')) this.attempts.delete(id);
    else this.attempts.set(id, { ...attempt, retryAt: Date.now() + attempt.delay });
  }

  async _attempt(id, homeId, generation) {
    try {
      const exported = await this.request(id, 'POST', '/api/archive-move/export', {});
      if (!this._active(homeId, generation) || exported.kind !== 'mousecrew') return false;
      if (categories(this.selection.moveProgress(id)).archive?.status !== 'partial') this._record(id, homeId, generation, 'pending', null);
      const refused = [];
      for (const window of exported.windows) {
        if (!window.count) continue;
        const refusal = await this._copyWindow(id, homeId, generation, exported.device, window);
        if (refusal === false) return;
        if (refusal) refused.push(refusal);
      }
      if (refused.length) {
        if (this._record(id, homeId, generation, 'partial', 'windows_refused', refused)) {
          const each = refused.map(item => `${String(item.name || item.windowId).replace(/[\r\n]+/g, ' ')}（${REASONS[item.reason] || item.reason}）`).join('、');
          this.logger(`原话搬迁有 ${refused.length} 扇家里没收下：${each}；别的已搬完，本机原件留着`);
        }
        return;
      }
      this._record(id, homeId, generation, 'done', null);
    } catch (error) {
      if (!this._active(homeId, generation)) return;
      const reason = [error.backendCode, error.code].find(value => typeof value === 'string' && value) || 'home_unreachable';
      if (this._record(id, homeId, generation, 'blocked', reason))
        this.logger(`原话搬迁卡住了：${REASONS[reason] || '设备暂时没能完成搬迁，本机原件保留着，稍后会再试'}`);
      return false;
    }
  }

  async _copyWindow(id, homeId, generation, device, window) {
    let after = 0, sent = 0;
    for (;;) {
      if (!this._active(homeId, generation)) return false;
      const page = await this.request(id, 'POST', '/api/archive-move/export', { windowId: window.windowId, after });
      if (!this._active(homeId, generation)) return false;
      if (page.device !== device) failed('source_changed');
      if (page.rows.length) {
        let result;
        try {
          result = await this.request(homeId, 'POST', '/api/archive-move/import', { device, rows: page.rows });
        } catch (error) {
          if (!REFUSED.has(error.backendCode)) throw error;
          return { windowId: window.windowId, name: window.name ?? null, reason: error.backendCode };
        }
        if (!Number.isSafeInteger(result.imported) || result.imported < 0
            || !Number.isSafeInteger(result.duplicate) || result.duplicate < 0
            || result.imported + result.duplicate !== page.rows.length) failed('count_mismatch');
        sent += page.rows.length;
      }
      if (page.done) break;
      if (!Number.isSafeInteger(page.after) || page.after <= after) failed('invalid_export');
      after = page.after;
    }
    if (sent !== window.count) failed('count_mismatch');
    if (!this._active(homeId, generation)) return false;
    const result = await this.request(id, 'POST', '/api/archive-move/commit',
      { windowId: window.windowId, count: window.count, digest: window.digest });
    if (result.moved !== sent) failed('count_mismatch');
    return null;
  }
}

module.exports = HubMove;
