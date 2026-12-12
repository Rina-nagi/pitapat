'use strict';

const { capabilitiesFor } = require('./runner-capabilities');
const { isSafetyFailure } = require('./cybersecurity-risk-hold');
const { isSessionRejectedFailure } = require('./session-rejected-hold');
const { windowModelFailure } = require('./runners/window-config');
const loginRecovery = require('./pi-login-recovery');

const failures = new WeakMap();
const REPEAT_QUIET_MS = 30 * 60_000;
const REPEAT_NOTE = '\n30 分钟内同一个模型别的窗口再失败，不再一条条报。';
const recoveries = new WeakMap();
const IGNORED_STARTS = [
  /^fetch failed\b/i,
  /^terminated\b/i,
  /^Request timed out\b/i,
  /^Connection error\b/i,
  /^upstream connect error or disconnect\/reset before headers\b/i,
  /^Codex SSE response headers timed out after \d+ms\b/i,
  /^Provider finish_reason: network_error\b/i,
  /^(?:This operation was aborted|Request was aborted|Request aborted)\b/i,
  /^API Error: (?:Connection lost mid-response|Connection dropped|Unable to connect to API|No response from API|The response stopped arriving)\b/i,
];

function failureForRuntime(runtime) {
  return failures.get(runtime)?.failure || null;
}

function modelKey(cfg) {
  return JSON.stringify(windowModelFailure(cfg).key);
}

function safeLine(message) {
  return String(message).split(/\r?\n/, 1)[0].trim()
    .replace(/sk-[\w-]+/g, '[已遮盖]')
    .replace(/\bBearer\s+[^\s"'<>]+/gi, 'Bearer [已遮盖]')
    .slice(0, 240);
}

function createModelFailure({
  manager, report, runCommand = require('./run-command'), readCredential,
}) {
  function attachRecovery(runtime, agent) {
    if (!runtime) return;
    const cfg = manager.get(agent);
    const existing = recoveries.get(runtime);
    if (!loginRecovery.supports(cfg)) {
      if (existing && runtime._loginFailureRecovery === existing) {
        delete runtime._loginFailureRecovery;
      }
      recoveries.delete(runtime);
      return;
    }
    let handler = existing;
    if (!handler) {
      handler = (_job, message) => {
        const recover = loginRecovery.handlerFor(manager.get(agent), runCommand, readCredential);
        return recover ? recover({ message }) : null;
      };
      handler.matches = message => loginRecovery.matches(manager.get(agent), message);
      recoveries.set(runtime, handler);
    }
    runtime._loginFailureRecovery = handler;
  }

  function onLog(event) {
    if (event?.kind === 'turn-start' && event.agent) {
      attachRecovery(manager.runtime(event.agent), event.agent);
      return;
    }
    if (event?.kind !== 'turn-end' || !event.agent || event.localCommand) return;
    const cfg = manager.get(event.agent);
    if (cfg?.transport !== 'local' || !capabilitiesFor(cfg.runner).modelTurns) return;
    const runtime = manager.runtime(event.agent);
    if (!runtime || isSafetyFailure(event) || isSessionRejectedFailure(event)) return;
    if (event.outcome === 'finished' && !event.truncated) {
      failures.delete(runtime);
      return;
    }
    const original = String(event.message || '').split(/\r?\n/, 1)[0].trim();
    const loginFailure = event.loginRecovery === 'failed';
    if (event.outcome !== 'failed'
        && !(event.outcome === 'finished' && event.truncated)
        && !(event.outcome === 'process-lost' && /^no output for\b/.test(original))) return;
    if (!loginFailure && (IGNORED_STARTS.some(pattern => pattern.test(original))
        || /usage limit/i.test(original))) return;
    if (failures.has(runtime)) return;
    const message = loginFailure
      ? safeLine(event.message || '登录失效了，请重新登录。')
      : safeLine(original || (event.truncated
        ? windowModelFailure(cfg).truncated
        : '模型请求失败'));
    failures.set(runtime, { failure: { message, at: new Date().toISOString() }, model: modelKey(cfg) });
    const name = String(cfg.displayName || event.agent).replaceAll('@', '＠');
    const model = windowModelFailure(cfg, runtime.runner).label;
    const content = loginFailure
      ? `【壳子报的，不是 ${name} 自己说的】\n${name}：${message}`
      : `【壳子报的，不是 ${name} 自己说的】\n${name} 的模型请求失败（${model}）：${message}。窗口仍会收话，下一轮正常跑完才消掉。`;
    void Promise.resolve().then(() => report(event.agent, `${content}${REPEAT_NOTE}`.replaceAll('@', '＠'), {
      caller: 'model-failure', eventName: loginFailure ? '登录失效' : '模型请求失败',
      once: { key: `model-failure:${modelKey(cfg)}:${loginFailure ? 'login' : 'request'}`, until: Date.now() + REPEAT_QUIET_MS },
    })).catch(error => {
      manager.emit('log', { kind: 'log', agent: event.agent,
        message: `模型失败报告没送到：${safeLine(error.code || error.message)}` });
    });
  }

  function clear(event) {
    if (event?.agent) {
      const runtime = manager.runtime(event.agent);
      if (runtime) failures.delete(runtime);
    }
  }

  function onRoster(event) {
    const runtime = manager.instances.get(event.agent);
    const record = failures.get(runtime);
    if (record && record.model !== modelKey(manager.get(event.agent))) failures.delete(runtime);
  }

  function onCollect(event) {
    if (['start', 'end'].includes(event?.phase)) clear(event);
  }

  manager.on('log', onLog);
  manager.on('session:change', clear);
  manager.on('side:collect', onCollect);
  manager.on('roster:local', onRoster);
  return {
    stop() {
      manager.off('log', onLog);
      manager.off('session:change', clear);
      manager.off('side:collect', onCollect);
      manager.off('roster:local', onRoster);
      for (const runtime of manager.instances.values()) {
        failures.delete(runtime);
        const handler = recoveries.get(runtime);
        if (handler && runtime._loginFailureRecovery === handler) {
          delete runtime._loginFailureRecovery;
        }
        recoveries.delete(runtime);
      }
    },
  };
}

module.exports = createModelFailure;
module.exports.failureForRuntime = failureForRuntime;
