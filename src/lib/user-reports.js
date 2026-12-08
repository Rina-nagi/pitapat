'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { uncollectedWindows } = require('./uncollected-windows');

const FILE = 'user-reports.json';
const VERSION = 1;
const MAX_REPORTS = 200;
const MAX_NOTIFICATIONS = 200;
const RECENT_NOTIFICATIONS = 50;
const RESOLVED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const OPEN_STATES = new Set(['transferred', 'direct']);

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

// Which failure reports are not delivered to the main agent: with 'window' only the
// main window's own, with 'workspace' every one from inside the main agent's workspace.
function skipsMainAgent(skipOwn, { windowId, workspace }, main) {
  if (!main.window) return false;
  if (skipOwn === 'window') return windowId === main.window;
  if (skipOwn === 'workspace') return !!workspace && workspace === main.workspace;
  return false;
}

function clipped(value, limit) {
  const characters = Array.from(text(value));
  return characters.length > limit ? `${characters.slice(0, limit - 1).join('')}…` : characters.join('');
}

class UserReports {
  constructor({ dataDir, manager, mainAgent, phonePush = null, logbook = null,
    now = Date.now, randomUUID = crypto.randomUUID, fileSystem = fs }) {
    this.file = path.join(dataDir, FILE);
    this.manager = manager;
    this.mainAgent = mainAgent;
    this.phonePush = phonePush;
    this.logbook = logbook;
    this.now = now;
    this.randomUUID = randomUUID;
    this.fs = fileSystem;
    this.state = { version: VERSION, reports: [], notifications: [] };
    this.approvalRequests = new Map();
    this._load();
  }

  _timestamp() {
    return new Date(this.now()).toISOString();
  }

  _log(message) {
    try { this.logbook?.append({ level: 'warn', kind: 'user-reports', text: message }); }
    catch { /* reporting must not break the original delivery */ }
  }

  _load() {
    let parsed;
    try { parsed = JSON.parse(this.fs.readFileSync(this.file, 'utf8')); }
    catch (error) {
      if (error.code !== 'ENOENT') this._log(`用户通知记录读坏了，按没有处理：${error.code || 'unknown'}`);
      return;
    }
    const reportsValid = Array.isArray(parsed?.reports) && parsed.reports.every(item => (
      item && typeof item === 'object' && typeof item.id === 'string' && typeof item.state === 'string'
    ));
    const notificationsValid = Array.isArray(parsed?.notifications) && parsed.notifications.every(item => (
      item && typeof item === 'object' && typeof item.id === 'string' && typeof item.kind === 'string'
    ));
    if (!parsed || parsed.version !== VERSION || !reportsValid || !notificationsValid) {
      this._log('用户通知记录形状不对，按没有处理');
      return;
    }
    this.state = parsed;
  }

  _prune() {
    const cutoff = this.now() - RESOLVED_RETENTION_MS;
    this.state.reports = this.state.reports.filter(report => OPEN_STATES.has(report.state)
      || Date.parse(report.resolvedAt || report.updatedAt || 0) >= cutoff).slice(-MAX_REPORTS);
    const approvals = this.state.notifications.filter(item => item.kind === 'approval' && !item.closed);
    const recent = this.state.notifications.slice(-MAX_NOTIFICATIONS);
    const ids = new Set(recent.map(item => item.id));
    this.state.notifications = [...approvals.filter(item => !ids.has(item.id)), ...recent];
  }

  _save() {
    this._prune();
    try { this._write(); return true; }
    catch (error) {
      this._log(`用户通知记录写不进去：${error.code || 'unknown'}`);
      return false;
    }
  }

  _write() {
    const temporary = path.join(path.dirname(this.file), `.${FILE}.${process.pid}.${this.randomUUID()}.tmp`);
    try {
      this.fs.writeFileSync(temporary, `${JSON.stringify(this.state, null, 2)}\n`);
      this.fs.renameSync(temporary, this.file);
    } catch (error) {
      try { this.fs.unlinkSync(temporary); } catch { /* absent */ }
      throw error;
    }
  }

  removeRetracted(windowId, startedAt, endedAt) {
    const start = Date.parse(startedAt), end = Date.parse(endedAt);
    const matches = item => item.windowId === windowId
      && Date.parse(item.createdAt) >= start && Date.parse(item.createdAt) <= end;
    const reports = this.state.reports, notifications = this.state.notifications;
    this.state.reports = reports.filter(item => !matches(item));
    let redacted = 0;
    this.state.notifications = notifications.filter(item => !matches(item)).map(item => {
      const updated = Date.parse(item.updatedAt);
      if (item.kind !== 'approval' || item.windowId !== windowId || !(Date.parse(item.createdAt) < start)
          || !(updated >= start && updated <= end) || !item.body?.startsWith('在等你批准：')
          || item.body === '在等你批准：一项操作') return item;
      redacted++;
      return { ...item, body: '在等你批准：一项操作', revision: item.revision + 1 };
    });
    const count = reports.length + notifications.length - this.state.reports.length - this.state.notifications.length + redacted;
    if (count) try { this._write(); } catch (error) {
      this.state.reports = reports;
      this.state.notifications = notifications;
      throw error;
    }
    return count;
  }

  _windowName(agent) {
    const cfg = this.manager.get(agent);
    return text(cfg?.displayName || cfg?.id || agent) || '这个窗口';
  }

  _mainAvailability(windowId, skipOwn) {
    const main = this.mainAgent.resolve();
    const mainName = text(main.agent?.displayName || main.agent?.id) || '主 agent';
    if (!main.window) {
      const reasons = {
        missing: '还没设主 agent', invalid: '主 agent 配置认不出来',
        unknown_workspace: '主 agent 工作区不存在', no_window: '主 agent 还没有窗口',
        ambiguous: '主 agent 有两个主窗',
      };
      const unavailable = reasons[main.problem] || '主 agent';
      return { available: false, deliver: false, main, mainName: unavailable, reason: unavailable };
    }
    const cfg = windowId === null ? null : this.manager.get(windowId);
    const skipDelivery = skipsMainAgent(skipOwn, { windowId, workspace: cfg?.workspace }, main);
    if (windowId === main.window) {
      return { available: false, deliver: !skipDelivery, main, mainName, reason: '主 agent 自己就是出事的窗口' };
    }
    if (skipDelivery) {
      return { available: false, deliver: false, main, mainName, reason: '主 agent 自己的工作区出了事' };
    }
    const status = this.manager.status()[main.window] || {};
    if (status.login?.needed) return { available: false, deliver: true, main, mainName, reason: '主 agent 需要重新登录' };
    if (status.washLocked) return { available: false, deliver: true, main, mainName, reason: '主 agent 正在换窗锁住' };
    if (this.manager.runtime(main.window)?.humanReviewHeld?.()) {
      const hold = status.humanReviewHold;
      const reason = hold?.reason === 'quota'
        ? `主 agent 额度用完 · ${new Date(hold.releaseAt).toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })} 重置`
        : hold?.reason === 'session_rejected' ? '主 agent 的会话被模型拒了 · 要换会话'
          : '主 agent 被网安风险停住';
      return { available: false, deliver: true, main, mainName, reason };
    }
    if (status.process?.reason === 'error' && !status.process.nextRestartAt) {
      return { available: false, deliver: true, main, mainName, reason: '主 agent 的进程停着' };
    }
    return { available: true, deliver: true, main, mainName, reason: null };
  }

  _newNotification(fields) {
    return {
      id: `notice-${this.randomUUID()}`, closed: false, revision: 1,
      createdAt: this._timestamp(), updatedAt: this._timestamp(), ...fields,
    };
  }

  _recordNotification(fields) {
    const item = this._newNotification(fields);
    this.state.notifications.push(item);
    return item;
  }

  _reportNotification(report, phase, reason = null, record = true) {
    let body;
    if (phase === 'transferred') body = `${report.eventName}，已转接至${report.mainName}处理`;
    else if (phase === 'direct') {
      const why = reason && reason !== report.mainName ? `（${reason}）` : '';
      body = `${report.eventName}。${report.mainName || '主 agent'}，现在收不到${why}，请你打开 App 看一下${report.windowName}`;
    } else if (phase === 'need_user') {
      body = `${report.eventName}，${report.mainName}处理不了，要你：${report.resolution}`;
    } else body = `${report.eventName}，${report.mainName}已处理：${report.resolution}`;
    const fields = {
      kind: 'report', reportId: report.id, phase, windowId: report.windowId,
      title: report.windowName, body,
    };
    return record ? this._recordNotification(fields) : this._newNotification(fields);
  }

  async _push(item) {
    if (!this.phonePush || item.kind !== 'report') return 0;
    try {
      const result = await this.phonePush.notify(
        'report', item.windowId || '', item.title, item.body, [], item.id,
      );
      return Number.isInteger(result?.targets) ? result.targets : 0;
    } catch (error) {
      this._log(`用户手机推送没发出去：${error.code || 'unknown'}`);
      return 0;
    }
  }

  beginFailure({ agent, message, caller = 'failure-report', eventName,
    skipOwn = null, windowId, windowName }) {
    const name = text(eventName) || '出了事';
    if (!text(eventName)) this._log(`报告 ${caller} 没带事件名，推送按“出了事”处理`);
    const targetId = windowId === null ? null : text(windowId) || agent;
    const targetName = text(windowName) || (targetId === null ? 'App 后台' : this._windowName(targetId));
    const availability = this._mainAvailability(targetId, skipOwn);
    // Not delivered to a main agent means nobody ever gets the id to close it, so it is
    // closed once pushed and never absorbs the next one.
    const closedOnPush = !availability.deliver;
    let report = closedOnPush ? null : this.state.reports.find(item => OPEN_STATES.has(item.state)
      && item.windowId === targetId && item.caller === caller);
    const first = !report;
    let persisted = true;
    if (!report) {
      report = {
        id: `report-${this.randomUUID()}`, sourceAgent: agent, windowId: targetId,
        windowName: targetName, caller, eventName: name, createdAt: this._timestamp(),
        updatedAt: this._timestamp(),
        state: closedOnPush ? 'pushed' : availability.available ? 'transferred' : 'direct',
        initialPhase: null, mainWindow: availability.main.window || null, mainName: availability.mainName,
        reason: availability.reason, resolution: null, resolvedAt: closedOnPush ? this._timestamp() : null,
      };
      this.state.reports.push(report);
      persisted = this._save();
      if (!persisted) this.state.reports = this.state.reports.filter(item => item.id !== report.id);
    } else {
      report.updatedAt = this._timestamp();
      this._save();
    }
    const instruction = `编号 ${report.id}。处理完调 report_done，带这个编号和一句你怎么处理的，用户会收到推送；你处理不了就带 need_user。`;
    const prepared = {
      id: report.id, first, report,
      deliverWindow: availability.deliver ? availability.main.window : null,
      waitForAcceptance: availability.available && report.state === 'transferred',
      message: `${message}\n\n${instruction}`,
    };
    if (first && !availability.available) void this.deliveryStarted(prepared);
    return prepared;
  }

  async deliveryStarted(prepared) {
    if (!prepared?.first) return 0;
    const stored = this.state.reports.find(item => item.id === prepared.id);
    const report = stored || prepared.report;
    if (!report || report.initialPhase) return 0;
    const phase = report.state === 'transferred' ? 'transferred' : 'direct';
    report.initialPhase = phase;
    report.updatedAt = this._timestamp();
    const notification = this._reportNotification(report, phase, report.reason, Boolean(stored));
    if (stored) this._save();
    return this._push(notification);
  }

  async deliveryFailed(prepared, reason = '递话没送进去') {
    const stored = this.state.reports.find(item => item.id === prepared?.id);
    const report = stored || prepared?.report;
    if (!report || !OPEN_STATES.has(report.state) || report.state === 'direct') return 0;
    report.state = 'direct';
    report.reason = reason;
    report.updatedAt = this._timestamp();
    if (!report.initialPhase) return this.deliveryStarted({ ...prepared, first: true, report });
    const notification = this._reportNotification(report, 'direct', report.reason, Boolean(stored));
    if (stored) this._save();
    return this._push(notification);
  }

  openReports() {
    return this.state.reports.filter(report => OPEN_STATES.has(report.state)).slice(-10).reverse()
      .map(report => ({ id: report.id, window: report.windowName, event: report.eventName }));
  }

  async complete(id, resolution, needUser = false) {
    const method = text(resolution);
    if (!method || Array.from(method).length > 200) {
      return { ok: false, status: 400, error: '处理方式必填，最多 200 字' };
    }
    if (typeof needUser !== 'boolean') return { ok: false, status: 400, error: 'need_user must be boolean' };
    const report = this.state.reports.find(item => item.id === text(id));
    if (!report) return { ok: false, status: 404, error: '不认识这个编号', open: this.openReports() };
    if (!OPEN_STATES.has(report.state)) {
      return { ok: false, status: 409, error: '这件事已经标过了', resolution: report.resolution, need_user: report.state === 'need_user' };
    }
    const main = this.mainAgent.resolve();
    report.mainName = text(main.agent?.displayName || main.agent?.id) || report.mainName || '主 agent';
    report.state = needUser ? 'need_user' : 'handled';
    report.resolution = method;
    report.updatedAt = this._timestamp();
    report.resolvedAt = report.updatedAt;
    const notification = this._reportNotification(report, report.state);
    this._save();
    const phones = await this._push(notification);
    return { ok: true, status: 200, report: { id: report.id, state: report.state, resolution: method },
      notification: this._publicNotification(notification), delivered: { desktop: 1, phones } };
  }

  _publicNotification(item) {
    return {
      id: item.id, kind: item.kind, ...(item.reportId ? { reportId: item.reportId } : {}),
      ...(item.phase ? { phase: item.phase } : {}), windowId: item.windowId,
      title: item.title, body: item.body, closed: item.closed, revision: item.revision,
      createdAt: item.createdAt, updatedAt: item.updatedAt,
    };
  }

  _setApproval(agent, approvals, save = true) {
    const waiting = Array.isArray(approvals) ? approvals : [];
    const active = [...this.state.notifications].reverse()
      .find(item => item.kind === 'approval' && item.windowId === agent && !item.closed);
    if (!waiting.length) {
      if (!active) return false;
      active.closed = true;
      active.revision += 1;
      active.updatedAt = this._timestamp();
      if (save) this._save();
      return true;
    }
    const title = this._windowName(agent);
    const body = waiting.length === 1
      ? `在等你批准：${clipped(waiting[0]?.title, 40) || '一项操作'}`
      : `在等你批准 ${waiting.length} 件`;
    if (active) {
      if (active.title === title && active.body === body) return false;
      active.title = title;
      active.body = body;
      active.revision += 1;
      active.updatedAt = this._timestamp();
    } else {
      this._recordNotification({ kind: 'approval', windowId: agent, title, body });
    }
    if (save) this._save();
    return true;
  }

  approvalOpened(agent, approval) {
    const requests = this.approvalRequests.get(agent)
      || new Map((this.manager.status()[agent]?.approvals || []).map(item => [item.requestId, item]));
    requests.set(approval.requestId, approval);
    this.approvalRequests.set(agent, requests);
    this._setApproval(agent, [...requests.values()]);
  }

  approvalResolved(agent, requestId) {
    const requests = this.approvalRequests.get(agent)
      || new Map((this.manager.status()[agent]?.approvals || []).map(item => [item.requestId, item]));
    requests.delete(requestId);
    this.approvalRequests.set(agent, requests);
    this._setApproval(agent, [...requests.values()]);
  }

  _syncApprovals() {
    const agents = uncollectedWindows(this.manager.list());
    const statuses = this.manager.status(agents.map(window => window.id));
    const live = new Set(agents.map(cfg => cfg.id));
    let changed = false;
    for (const cfg of agents) {
      const observed = this.approvalRequests.has(cfg.id)
        ? [...this.approvalRequests.get(cfg.id).values()]
        : statuses[cfg.id]?.approvals || [];
      changed = this._setApproval(cfg.id, observed, false) || changed;
    }
    for (const item of this.state.notifications) {
      if (item.kind === 'approval' && !item.closed && !live.has(item.windowId)) {
        changed = this._setApproval(item.windowId, [], false) || changed;
      }
    }
    if (changed) this._save();
  }

  list() {
    this._syncApprovals();
    const recent = this.state.notifications.slice(-RECENT_NOTIFICATIONS)
      .filter(item => item.kind !== 'approval' || item.closed);
    const openApprovals = this.state.notifications.filter(item => item.kind === 'approval' && !item.closed)
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)).slice(0, 25);
    return [...openApprovals, ...recent].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .map(item => this._publicNotification(item));
  }
}

module.exports = { UserReports, FILE, skipsMainAgent };
