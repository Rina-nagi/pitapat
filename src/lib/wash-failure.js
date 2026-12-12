'use strict';

const { skipsMainAgent } = require('./user-reports');

const REASONS = Object.freeze({
  prewrite_prepare_failed: '分叉起不来',
  prewrite_failed: '分叉中途失败',
  prewrite_exited: '分叉中途退出',
  prewrite_stalled: '分叉十分钟没动静',
  prewrite_timeout: '分叉写了三十分钟还没完',
  no_file: '分叉没有写出交接',
  invalid_file: '分叉写出的交接不是普通文件',
  empty_file: '分叉写出的交接是空的',
  stale_file: '分叉写出的交接不是这一次的',
  timeout: '自己写交接超时',
  forge_failed: '新会话没建成',
  backend_restart: '后台在换窗中途重启',
});

// once = { key, until }: the same key is delivered only the first time until `until` (ms) has passed.
function createOnce() {
  const quietUntil = new Map();
  return function first(once) {
    if (!once?.key || !Number.isFinite(once.until)) return true;
    const now = Date.now();
    for (const [key, until] of quietUntil) if (until <= now) quietUntil.delete(key);
    if (quietUntil.has(once.key)) return false;
    quietUntil.set(once.key, once.until);
    return true;
  };
}

function createHomeFailureReporter({ manager, mainAgent, homeBridge = null, dispatcher = null,
  userReports = null, log = null }) {
  let missingHumanMentionLogged = false;
  const first = createOnce();
  const writeLog = (agent, message) => {
    if (log) { log(agent, message); return; }
    manager.emit('log', { kind: 'log', agent, message, pairedWithFlow: true });
  };
  const send = async (agent, work, onFailure = null) => {
    try { await work(); return true; }
    catch (error) {
      writeLog(agent, `failure report was not delivered: ${error.code || 'unknown'}`);
      if (onFailure) await onFailure(error);
      return false;
    }
  };
  // The delivery promise settles only when the main agent's whole turn ends; a turn that
  // started already has the report, even if that turn fails later.
  function deliverToMain(agent, window, message, caller) {
    let started = false;
    const deliver = dispatcher?.deliverDirect || manager.sendBackgroundMessage.bind(manager);
    const onStart = () => { started = true; };
    return send(agent, () => deliver(window, message, { showReply: false, caller, onStart }))
      .then(delivered => delivered || started);
  }
  function homeAttempts(agent, cfg, message, { sender, mentionHuman, skipOwn, caller }) {
    const main = mainAgent.resolve();
    const skipMain = skipsMainAgent(skipOwn, { windowId: agent, workspace: cfg?.workspace }, main);
    if (skipMain && skipOwn === 'workspace') return [];
    const attempts = [];
    const toHuman = mentionHuman || skipMain;
    if (main.window && !skipMain) attempts.push(deliverToMain(agent, main.window, message, caller));
    const mentions = [];
    if (!main.window && homeBridge?.config.mainAgentMention) {
      mentions.push(`@${homeBridge.config.mainAgentMention}`);
    }
    if (toHuman && homeBridge?.config.humanMention) {
      mentions.push(`@${homeBridge.config.humanMention}`);
    } else if (toHuman && !missingHumanMentionLogged) {
      missingHumanMentionLogged = true;
      writeLog(agent, 'home bridge humanMention is not configured; delivery failure report cannot mention the human');
    }
    const groupSender = sender || cfg.workspaceIdentity?.id;
    const shouldPost = toHuman || (!main.window && mentions.length > 0);
    if (!shouldPost || !homeBridge || !groupSender) return attempts;
    const content = mentions.length ? `${mentions.join(' ')} ${message}` : message;
    attempts.push(send(agent, () => homeBridge.reportGroup(groupSender, content, true)));
    return attempts;
  }
  // Nobody got it (no main agent or skipped, no group post, or both failed): keep it as this
  // device's own user report. Only the local notification — never a second main-agent delivery.
  async function keepLocally(attempts, failure) {
    if ((await Promise.all(attempts)).includes(true)) return;
    writeLog(failure.agent, 'failure report reached nobody; kept as a local user report');
    await userReports.deliveryFailed(userReports.beginFailure(failure));
  }
  async function report(agent, message, {
    sender = null, mentionHuman = false, skipOwn = null, caller = 'failure-report',
    eventName = null, userWindowId, userWindowName,
  } = {}) {
    const cfg = manager.get(agent);
    if (!cfg && !sender) return;
    if (!homeBridge && userReports) {
      const prepared = userReports.beginFailure({
        agent, message, caller, eventName, skipOwn,
        windowId: userWindowId, windowName: userWindowName,
      });
      if (!prepared.deliverWindow) return;
      let settleAcceptance;
      const acceptance = new Promise(resolve => { settleAcceptance = resolve; });
      let deliveryState = 'waiting';
      const accepted = () => {
        if (deliveryState !== 'waiting') return;
        deliveryState = 'accepted';
        settleAcceptance({ accepted: true });
      };
      let pending;
      try {
        const deliver = dispatcher?.deliverDirect || manager.sendBackgroundMessage.bind(manager);
        pending = deliver(prepared.deliverWindow, prepared.message, {
          showReply: false, caller,
          ...(prepared.waitForAcceptance
            ? dispatcher ? { onAccepted: accepted } : { onStart: accepted }
            : {}),
        });
      } catch (error) {
        writeLog(agent, `failure report was not delivered: ${error.code || 'unknown'}`);
        void userReports.deliveryFailed(prepared);
        return;
      }
      if (!prepared.waitForAcceptance) {
        Promise.resolve(pending).catch((error) => {
          writeLog(agent, `failure report was not delivered: ${error.code || 'unknown'}`);
          void userReports.deliveryFailed(prepared);
        });
        return;
      }
      Promise.resolve(pending).then((result) => {
        if (deliveryState !== 'waiting') return;
        if (result?.skipped === 'queued') {
          deliveryState = 'queued';
          settleAcceptance({ queued: true });
          return;
        }
        deliveryState = 'failed';
        settleAcceptance({ error: new Error('delivery completed without queue acceptance') });
      }, (error) => {
        if (deliveryState === 'waiting') {
          deliveryState = 'failed';
          settleAcceptance({ error });
          return;
        }
        writeLog(agent, `failure report was not delivered: ${error.code || 'unknown'}`);
        void userReports.deliveryFailed(prepared);
      });
      const outcome = await acceptance;
      if (outcome.queued) {
        void userReports.deliveryFailed(prepared, '主 agent 的副窗在排队');
        return;
      }
      if (outcome.error) {
        writeLog(agent, `failure report was not delivered: ${outcome.error.code || 'unknown'}`);
        void userReports.deliveryFailed(prepared);
        return;
      }
      void userReports.deliveryStarted(prepared);
      return;
    }
    const attempts = homeAttempts(agent, cfg, message, { sender, mentionHuman, skipOwn, caller });
    if (!userReports) return;
    void keepLocally(attempts, {
      agent, message, caller, eventName, skipOwn, windowId: userWindowId, windowName: userWindowName,
    });
  }
  return async function reportOnce(agent, message, options = {}) {
    if (first(options.once)) return report(agent, message, options);
    writeLog(agent, `same report already delivered, not again: ${options.once.key}`);
  };
}

class WashFailure {
  constructor({ manager, mainAgent, homeBridge = null, dispatcher = null, userReports = null,
    now = Date.now }) {
    this.manager = manager;
    this.mainAgent = mainAgent;
    this.homeBridge = homeBridge;
    this.dispatcher = dispatcher;
    this.now = now;
    this.reportFailure = createHomeFailureReporter({ manager, mainAgent, homeBridge, dispatcher,
      userReports, log: (agent, message) => this._log(agent, message) });
    manager.on('handoff-prewrite:failure', event => this.prewriteFailed(event));
    manager.on('wash-failure:outcome', event => this.outcome(event));
  }

  prewriteFailed({ agent, sessionId, reason, detail }) {
    const cfg = this.manager.get(agent);
    const runtime = this.manager.runtime(agent);
    if (!cfg || !runtime || runtime.status().sessionId !== sessionId) return false;
    const status = runtime.status();
    const by = cfg.autoWash?.by === 'compactions' ? 'compactions' : 'tokens';
    const current = by === 'compactions' ? status.compactions : status.context?.tokens;
    const incident = { reason, detail: detail || null, at: new Date(this.now()).toISOString(),
      current: Number.isFinite(current) ? current : null,
      limit: Number.isFinite(cfg.autoWash?.limit) ? cfg.autoWash.limit : null, by };
    if (!runtime.markWashFailure(incident)) return false;
    this.manager.emit('wash', { agent, type: 'wash', phase: 'prewrite_failed', auto: true, reason });
    void this._report(agent, 'first', incident);
    if (status.state === 'busy') {
      try { runtime.armWashStop('step'); }
      catch (error) { this._log(agent, `wash failure stop gate failed: ${error.message}`); }
    }
    this.manager.scheduleAutoWash(agent);
    return true;
  }

  outcome({ agent, phase, incident, reason }) {
    if (!incident || !['done', 'failed'].includes(phase)) return;
    void this._report(agent, phase === 'done' ? 'second' : 'third', incident, reason);
  }

  async _report(agent, kind, incident, fallbackReason = null) {
    const cfg = this.manager.get(agent);
    if (!cfg) return;
    const name = cfg.displayName || cfg.id;
    const prefix = `【壳子报的，不是 ${name} 自己说的】`;
    let body;
    if (kind === 'first') {
      const current = incident.current ?? '未知';
      const limit = incident.limit ?? '未知';
      const mode = incident.by === 'compactions' ? '压缩次数' : 'tokens';
      const detail = incident.detail ? `，${incident.detail}` : '';
      body = `${name} 的窗口到了换窗那一段（${current} / ${limit}，按 ${mode}），后台分叉写交接没成：${REASONS[incident.reason] || '出了问题'}（${incident.reason}${detail}）。已经打断它这一轮、锁住窗口（只收人类的话，别的消息先排着），让它自己写交接换窗。请盯住这一轮；不管它自己换没换成，都去查分叉为什么没成，告诉人类。`;
    } else if (kind === 'second') {
      body = `${name} 自己写交接、换窗成了，窗口解锁了。分叉没成的原因还要查：${incident.reason}。`;
    } else {
      body = `${name} 自己写交接也没成：${REASONS[fallbackReason] || fallbackReason || '出了问题'}。窗口还锁着，只收人类的话。请告诉人类、修好这个 bug，然后在 App 里点那个窗口的「洗脸」重试换窗。`;
    }
    await this.reportFailure(agent, `${prefix}\n${body}`, {
      skipOwn: 'window', caller: 'wash-failure', eventName: '洗脸失败',
    });
  }

  _log(agent, message) {
    this.manager.emit('log', { kind: 'log', agent, message, pairedWithFlow: true });
  }
}

module.exports = WashFailure;
module.exports.createHomeFailureReporter = createHomeFailureReporter;
