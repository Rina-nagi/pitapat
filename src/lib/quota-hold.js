'use strict';

const fs = require('node:fs');
const path = require('node:path');
const runners = require('./runners');
const { lastReset, spentWindows } = require('./quota-line');
const { quotaIdentity } = require('./QuotaStore');

const resetMessageFile = path.join(__dirname, '../../kit/seat/quota-reset-message.md');

const MAX_SNAPSHOT_AGE_MS = 120_000;
const CALLER = 'quota-hold';
const quotaProviderNames = { kimi: 'Kimi', codex: 'Codex' };

function createQuotaHold({ manager, report }) {
  const pending = new Map();
  const holds = new Map();
  const handledResets = new Map();
  let stopped = false;

  function writeLog(agent, message) {
    manager.emit('log', { kind: 'log', agent, message });
  }

  function isCurrent(agent, entry) {
    return manager.instances.get(agent) === entry.runtime
      && entry.runtime.status().humanReviewHold === entry.hold;
  }

  function clear(agent) {
    const entry = holds.get(agent);
    if (!entry) return;
    holds.delete(agent);
    clearTimeout(entry.timer);
    entry.prewrite?.cancel();
  }

  function cancel(agent) {
    pending.delete(agent);
    const entry = holds.get(agent);
    if (entry && isCurrent(agent, entry)) entry.runtime.releaseHumanReviewHold();
    clear(agent);
  }

  async function wakeWindow(agent) {
    const text = fs.readFileSync(resetMessageFile, 'utf8').trimEnd();
    await manager.sendBackgroundMessage(agent, text, {
      showReply: true, caller: CALLER, threadName: manager.get(agent)?.side?.parentThread,
    });
  }

  function arm(agent, entry) {
    const remaining = Date.parse(entry.hold.releaseAt) - Date.now();
    entry.timer = setTimeout(() => {
      if (!isCurrent(agent, entry)) { clear(agent); return; }
      if (Date.parse(entry.hold.releaseAt) > Date.now()) { arm(agent, entry); return; }
      entry.runtime.releaseHumanReviewHold({ resume: true });
      entry.report?.(false);
      clear(agent);
      if (entry.active) void wakeWindow(agent).catch(error => writeLog(agent,
        `额度重置唤醒未送到：${error.code || error.message}`));
    }, Math.min(2 ** 31 - 1, Math.max(0, remaining)));
    entry.timer.unref?.();
  }

  function startHold(cfg, runtime, releaseAt, active) {
    if (!runtime.holdForHumanReview({ reason: 'quota', releaseAt })) return null;
    clear(cfg.id);
    const entry = { runtime, active, hold: runtime.status().humanReviewHold };
    holds.set(cfg.id, entry);
    arm(cfg.id, entry);
    writeLog(cfg.id, `额度停窗：窗口=${String(cfg.displayName || cfg.id).replaceAll('@', '＠')}，放开=${releaseAt}`);
    return entry;
  }

  async function writeAtLine(cfg, entry) {
    await Promise.resolve();
    if (!isCurrent(cfg.id, entry)) return;
    let written = false;
    try {
      entry.prewrite = manager.startQuotaHandoff(cfg.id, entry.runtime);
      written = Boolean(await entry.prewrite?.result);
    } catch (error) { writeLog(cfg.id, `额度停窗交接未写成：${error.code || error.message}`); }
    if (holds.get(cfg.id) === entry && isCurrent(cfg.id, entry)) {
      entry.report(written);
      entry.report = null;
    }
  }

  const wasRunning = runtime => Boolean(runtime.status().turn);

  function holdAtLine(cfg, quota, windows, at) {
    const releaseAt = lastReset(windows);
    if (stopped || Date.parse(releaseAt) <= Date.now() || manager.get(cfg.id) !== cfg || cfg.side?.collected) return false;
    if (handledResets.get(cfg.id)?.has(releaseAt)) return false;
    const runtime = manager.runtime(cfg.id);
    const entry = startHold(cfg, runtime, releaseAt, wasRunning(runtime));
    if (!entry) return false;
    rememberReset(cfg.id, releaseAt);
    entry.report = written => sendReport(cfg.id, cfg, quota, windows, releaseAt, { at, written });
    void writeAtLine(cfg, entry).catch(error => writeLog(cfg.id,
      `额度停窗交接未完成：${error.code || error.message}`));
    return true;
  }

  function rememberReset(agent, releaseAt) {
    let times = handledResets.get(agent);
    if (!times) { times = new Set(); handledResets.set(agent, times); }
    for (const time of times) if (Date.parse(time) <= Date.now()) times.delete(time);
    if (times.has(releaseAt)) return false;
    times.add(releaseAt);
    return true;
  }

  function sendReport(agent, cfg, quota, windows, releaseAt, early) {
    const name = String(cfg.displayName || agent).replaceAll('@', '＠');
    const provider = quotaProviderNames[quota.provider] || quota.provider;
    const labels = windows.map(window => window.minutes % 1440 === 0
      ? `${window.minutes / 1440} 天` : `${window.minutes / 60} 小时`).join('、');
    const reset = new Date(releaseAt).toLocaleString('zh-CN', {
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
    });
    const reached = early ? `到了 ${early.at}% 的线，交接${early.written ? '已写好' : '没写成'}` : '用完了';
    const message = `【壳子报的，不是 ${name} 自己说的】\n${name} 的 ${provider} ${labels}额度${reached}，壳子让它停到本机时间 ${reset} 重置。排着的话都留着，到点自己接着跑；等不了就找人。同一个号上别的窗口也一起停到这个时刻，不再一条条报。`;
    void Promise.resolve().then(() => report(agent, message, {
      caller: CALLER, eventName: early ? '额度到线停到重置' : '额度用完停到重置',
      once: { key: `quota:${quotaIdentity(quota)}:${releaseAt}`, until: Date.parse(releaseAt) },
    })).catch(error => writeLog(agent, `额度停窗报告没送到：${error.code || error.message}`));
  }

  async function check(event, cfg, runtime, token, triggeredAt) {
    const store = manager.deps.quotaStore;
    const liveQuota = runners.capabilitiesFor(cfg.runner).liveQuota;
    const before = store?.forWindow(runners.quotaProfileFor(cfg, runtime.runner.billing));
    if (!before?.provider) {
      if (liveQuota) writeLog(event.agent, '额度停窗未判：这一家没有可读的额度');
      return;
    }
    let refreshed = !liveQuota;
    const onQuota = quota => { if (store.sameQuota(quota, before)) refreshed = true; };
    if (!refreshed) {
      manager.on('quota', onQuota);
      try { await manager.refreshQuotas(); }
      finally { manager.off('quota', onQuota); }
    }
    if (stopped || pending.get(event.agent) !== token || manager.get(event.agent) !== cfg
        || manager.runtime(event.agent) !== runtime || runtime.humanReviewHeld()) return;
    const quota = store.forWindow(runners.quotaProfileFor(cfg, runtime.runner.billing));
    if (!refreshed || !quota.observedAt || Date.parse(quota.observedAt) < triggeredAt - MAX_SNAPSHOT_AGE_MS) {
      if (liveQuota) writeLog(event.agent, '额度停窗未判：刷新没读到额度或快照早于报错前两分钟');
      return;
    }
    const windows = spentWindows(quota, Date.now());
    if (!windows.length) {
      if (liveQuota) writeLog(event.agent, '额度停窗未判：没有用完且尚未重置的额度窗口');
      return;
    }
    const releaseAt = lastReset(windows);
    const shouldWake = wasRunning(runtime) || token.sawError;
    if (startHold(cfg, runtime, releaseAt, shouldWake) && rememberReset(cfg.id, releaseAt)) {
      sendReport(event.agent, cfg, quota, windows, releaseAt);
    }
  }

  function onFlow(event) {
    if (!event?.turn || !['retry', 'error'].includes(event.kind)) return;
    const current = pending.get(event.agent);
    if (current) {
      if (event.kind === 'error') current.sawError = true;
      return;
    }
    const cfg = manager.get(event.agent);
    if (cfg?.transport !== 'local') return;
    const runtime = manager.runtime(event.agent);
    if (!runtime || runtime.humanReviewHeld()
        || manager.deps.quotaStore?.forWindow(runners.quotaProfileFor(cfg, runtime.runner.billing)).billing !== 'subscription') return;
    const token = { sawError: event.kind === 'error' };
    pending.set(event.agent, token);
    void check(event, cfg, runtime, token, Date.now())
      .catch(error => writeLog(event.agent, `额度停窗未判：${error.code || error.message}`))
      .finally(() => { if (pending.get(event.agent) === token) pending.delete(event.agent); });
  }

  function onSessionChange(event) { if (event?.agent) cancel(event.agent); }
  function onCollect(event) {
    if (['start', 'end'].includes(event?.phase) && event.agent) cancel(event.agent);
  }

  function onRoster({ agent }) {
    const entry = holds.get(agent);
    if (entry && !isCurrent(agent, entry)) clear(agent);
  }

  function stop() {
    stopped = true;
    manager.off('flow', onFlow);
    manager.off('session:change', onSessionChange);
    manager.off('side:collect', onCollect);
    manager.off('agent:removed', onSessionChange);
    manager.off('roster:local', onRoster);
    manager.off('manager:destroy', stop);
    for (const agent of holds.keys()) clear(agent);
    pending.clear();
    handledResets.clear();
  }

  manager.on('flow', onFlow);
  manager.on('session:change', onSessionChange);
  manager.on('side:collect', onCollect);
  manager.on('agent:removed', onSessionChange);
  manager.on('roster:local', onRoster);
  manager.on('manager:destroy', stop);
  return { stop, holdAtLine };
}

module.exports = createQuotaHold;
module.exports.quotaProviderNames = quotaProviderNames;
