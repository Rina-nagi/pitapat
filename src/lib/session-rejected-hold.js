'use strict';

const { capabilitiesFor } = require('./runner-capabilities');
const { windowModelFailure } = require('./runners/window-config');

const REJECTED = /^(?:background completion turn failed: )?\{"detail"\s*:\s*"Bad Request"\}$/;
const REASON = 'session_rejected';
const CALLER = 'session-rejected-hold';

function firstLine(event) {
  return String(event?.message || '').split(/\r?\n/, 1)[0].trim();
}

function isSessionRejectedFailure(event) {
  return event?.outcome === 'failed' && REJECTED.test(firstLine(event));
}

function createSessionRejectedHold({ manager, report }) {
  function configFor(agent) {
    const cfg = manager.get(agent);
    if (!cfg || cfg.transport !== 'local' || !capabilitiesFor(cfg.runner).modelTurns) return null;
    return cfg;
  }

  function windowName(agent) {
    return String(manager.get(agent)?.displayName || agent).replaceAll('@', '＠');
  }

  function writeLog(agent, message) {
    manager.emit('log', { kind: 'log', agent, message, pairedWithFlow: true });
  }

  function sendReport(agent, cfg, event) {
    const name = windowName(agent), runtime = manager.runtime(agent);
    const model = windowModelFailure(cfg, runtime.runner).label;
    const original = firstLine(event).slice(0, 240)
      .replace(/sk-[\w-]+/g, '[已遮盖]').replace(/\bBearer\s+[^\s"'<>]+/gi, 'Bearer [已遮盖]');
    const message = `【壳子报的，不是 ${name} 自己说的】\n${name} 的会话被模型拒了（${model}）：${original}。这份会话坏了：同一份上下文再发，只会一样被拒。要换空会话——先替它写交接，再点「新会话」；排着的话先都留着（换过去不带过去，你自己私聊那句退回输入框，按回车重发）。还在跑的后台任务跟着停了，写交接时把要重跑的写进去。`;
    void Promise.resolve(report(agent, message.replaceAll('@', '＠'), {
      caller: CALLER, eventName: '会话被模型拒了',
    })).catch((error) => {
      writeLog(agent, `会话被拒停窗报告没送到：${String(error.code || error.message).replace(/sk-[\w-]+/g, '[已遮盖]').replace(/\bBearer\s+[^\s"'<>]+/gi, 'Bearer [已遮盖]')}`);
    });
  }

  function release(agent, resume) {
    manager.runtime(agent)?.releaseHumanReviewHold({ resume });
  }

  function onLog(event) {
    if (event?.kind !== 'turn-end' || !event.agent) return;
    if (!isSessionRejectedFailure(event)) return;
    const cfg = configFor(event.agent);
    if (!cfg) return;
    const runtime = manager.runtime(event.agent);
    if (!runtime) return;
    if (!runtime.holdForHumanReview({ reason: REASON })) return;
    writeLog(event.agent, `会话被模型拒了停窗：窗口=${windowName(event.agent)}`);
    sendReport(event.agent, cfg, event);
  }

  function onSessionChange(event) {
    if (event?.agent) release(event.agent, true);
  }

  function onCollect(event) {
    if (['start', 'end'].includes(event?.phase) && event.agent) release(event.agent, false);
  }

  manager.on('log', onLog);
  manager.on('session:change', onSessionChange);
  manager.on('side:collect', onCollect);

  return {
    stop() {
      manager.off('log', onLog);
      manager.off('session:change', onSessionChange);
      manager.off('side:collect', onCollect);
      for (const cfg of manager.list?.() || []) release(cfg.id, false);
    },
  };
}

module.exports = createSessionRejectedHold;
module.exports.isSessionRejectedFailure = isSessionRejectedFailure;