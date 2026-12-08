'use strict';

const { capabilitiesFor } = require('./runner-capabilities');
const { windowModelFailure } = require('./runners/window-config');

const SAFETY_REASONS = [
  /flagged for possible cybersecurity risk/,
  /anthropic\.com\/legal\/aup/,
  /content_filter/,
  /^Provider stopped with: sensitive\b/,
  /^The model refused to complete the request\b/,
  /considered high risk/,
];
const CALLER = 'cybersecurity-risk-hold';

function isSafetyFailure(event) {
  return (event.outcome === 'finished' && event.refused === true)
    || (event.outcome === 'failed' && SAFETY_REASONS.some(pattern => pattern.test(String(event.message || '').trim())));
}

function createCybersecurityRiskHold({ manager, report, nameFor = null }) {
  function configFor(agent) {
    const cfg = manager.get(agent);
    if (!cfg || cfg.transport !== 'local' || !capabilitiesFor(cfg.runner).modelTurns) return null;
    return cfg;
  }

  function windowName(agent) {
    return String(nameFor ? nameFor(agent) : (manager.get(agent)?.displayName || agent))
      .replaceAll('@', '＠');
  }

  function writeLog(agent, message) {
    manager.emit('log', { kind: 'log', agent, message, pairedWithFlow: true });
  }

  function sendReport(agent, cfg, event) {
    const name = windowName(agent), runtime = manager.runtime(agent);
    const model = windowModelFailure(cfg, runtime.runner).label;
    const original = String(event.message || 'stop_reason: refusal').split(/\r?\n/, 1)[0].trim()
      .replace(/sk-[\w-]+/g, '[已遮盖]').replace(/\bBearer\s+[^\s"'<>]+/gi, 'Bearer [已遮盖]').slice(0, 240);
    const message = `【壳子报的，不是 ${name} 自己说的】\n${name} 的窗口被模型那头的安全检查拦了（${model}），壳子让它停下了，排着的话都留着。原话：${original}。请人看一下：要换空会话就点「新会话」（排着的话不带过去；你自己私聊那句退回输入框，按回车重发）；要在原会话接着干，就在这个窗口里亲手发一句。`;
    void Promise.resolve(report(agent, message.replaceAll('@', '＠'), {
      caller: CALLER, eventName: '被安全检查拦下了',
    })).catch((error) => {
      writeLog(agent, `安全检查停窗报告没送到：${String(error.code || error.message).replace(/sk-[\w-]+/g, '[已遮盖]').replace(/\bBearer\s+[^\s"'<>]+/gi, 'Bearer [已遮盖]')}`);
    });
  }

  function release(agent, resume) {
    manager.runtime(agent)?.releaseHumanReviewHold({ resume });
  }

  function onLog(event) {
    if (event?.kind !== 'turn-end' || !event.agent) return;
    const cfg = configFor(event.agent);
    if (!cfg) return;
    const runtime = manager.runtime(event.agent);
    if (!runtime) return;
    if (!isSafetyFailure(event)) return;
    if (!runtime.holdForHumanReview()) return;
    writeLog(event.agent, `安全检查停窗：窗口=${windowName(event.agent)}`);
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

module.exports = createCybersecurityRiskHold;
module.exports.isSafetyFailure = isSafetyFailure;
