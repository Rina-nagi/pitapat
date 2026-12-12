'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { capabilitiesFor } = require('./runners');
const { windowBrain, sameBrain } = require('./order-brain');
const { DEFAULT_TIMEOUT_MS, hasResumableContent } = require('./session-handoff');
const { planCarry, freshSessionAfterCross } = require('./claude-session-carry');
const { carryStage } = require('./brain-switch-carry');
const createSwitchForge = require('./brain-switch-forge');
const transcribeEarlyPlan = require('./brain-switch-plan');
const finishHandoffEntries = require('./handoff-memory-entries');

const MANUAL_TIMEOUT_MS = 3 * 60 * 1000;

function withoutCarry(body) {
  if (!body || typeof body !== 'object') return body;
  const rest = { ...body };
  delete rest.carry;
  return rest;
}

function refused(status, reason) {
  return { ok: false, status, reason,
    body: { error: reason === 'agent_busy' ? 'agent is busy' : reason, code: reason } };
}

function createBrainSwitch({ manager, prepare, validate, commit, afterReplace }, deps = {}) {
  const fsImpl = deps.fs || fs;
  const now = deps.now || Date.now;
  const appRoot = deps.appRoot || path.resolve(__dirname, '..', '..');
  const forgeCarry = createSwitchForge({ manager, fsImpl, deps });
  const pending = new Map();
  const active = new Set();
  const last = new Map();
  let closed = false;

  function prepareTarget(id, body) {
    const prepared = prepare(id, body);
    return prepared.ok ? validate(prepared) : prepared;
  }

  function holdRefusalCode(runtime) {
    if (!runtime?.humanReviewHeld()) return null;
    const reason = runtime.status().humanReviewHold?.reason;
    if (reason === 'quota') return null;
    return reason === 'session_rejected' ? 'session_rejected_hold' : 'cybersecurity_hold';
  }

  function publish(request, result) {
    if (closed) return;
    const outcome = { agent: request.id, by: request.by, from: request.from, to: request.to,
      ok: result.ok, carried: result.carried || 'none', reason: result.reason || null,
      wasWorking: request.quotaHeld === true || request.idle === false, crossedAccount: result.crossedAccount === true,
      at: new Date(now()).toISOString() };
    last.set(request.id, outcome);
    manager.emit('brain-switch:done', outcome);
  }

  function cancel(id, reason) {
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    publish(request, { ok: false, reason });
  }

  function heldForSwitch(runtime, byHuman) {
    return !!runtime && (runtime.humanReviewHeld() || runtime.startupBlocked()
      || (byHuman && runtime.washLocked()));
  }

  function lock(id, runtime, byHuman = false) {
    if (active.has(id)) return null;
    const held = heldForSwitch(runtime, byHuman);
    if (!held && !manager.prepareReplace(id)) return null;
    runtime = manager.instances.get(id);
    const token = runtime.beginSessionChange({ force: held });
    return token ? { runtime, token } : null;
  }

  function recordHandoff(runtime, localSessionId, handoffPath, titleNames, titleFromParts) {
    if (typeof handoffPath !== 'string' || !runtime?._sessionLedger || !localSessionId) return;
    if (runtime._sessionLedger.recordSessionHandoff(localSessionId, handoffPath, titleNames, titleFromParts)) {
      runtime._saveSession();
    }
  }

  async function perform(request, runtime, token) {
    const { id, body, by, timeoutMs } = request;
    const config = manager.get(id);
    request.from = windowBrain(config);
    let prewritten = null, nextRuntime = null, nextToken = null, changed = false, switchedWithHandoff = false,
      entriesPath, stage = 'forge_failed', jobs = null, handoffTitleNames = [], handoffTitleFromParts;
    // prepareRunnerChange 清掉旧 runtime 的会话号，先存着——换定了要记在旧会话名下。
    const previousLocalSessionId = runtime.localSessionId;
    try {
      const hasContent = request.hasContent
        ?? (hasResumableContent(config, runtime) || runtime.startupBlocked());
      const carry = request.plan ?? planCarry({ config, prepared: prepareTarget(id, body) });
      if (carry.ok === false) return carry;
      let carried = carry.carried, reason = null, summary = null, handoffPath = null, startedAt = now(),
        crossedAccount = carry.crossedAccount === true, messages = [], keepFromIndex = 0, relayOptions = null, relayed = null;
      if (carried !== 'continued' && (hasContent || request.relay)) {
        const stage = await carryStage({ relay: request.relay,
          transcribe: request.transcribe === true, forbidHandoff: request.forbidHandoff === true,
          bodyRunner: body.runner,
          manager, fsImpl, now, appRoot, id, runtime, config, prepared: carry.prepared,
          token, timeoutMs, startedAt, crossedAccount, isClosed: () => closed, windowSize: deps.windowSize,
        });
        if (stage.refusal) return refused(stage.refusal.status, stage.refusal.reason);
        ({ carried, reason, summary = null, handoffPath = null, entriesPath, handoffTitleNames,
          handoffTitleFromParts, prewritten = null, messages = [], keepFromIndex = 0, relayOptions = null, relayed = null } = stage);
      }
      if (closed) return refused(500, 'failed');
      const hold = holdRefusalCode(runtime);
      if (by === 'quota' && hold) return refused(409, hold);
      const prepared = prepareTarget(id, body);
      if (!prepared.ok) return prepared;
      request.to = windowBrain(prepared.config);
      const forged = forgeCarry(id, prepared.config, runtime, { summary, messages, keepFromIndex, relayOptions,
        afterMs: carried === 'prewrite' ? prewritten?.startedAt : undefined });
      runtime.cancelSessionChangeWork(token, 'brain switch');
      stage = 'roster_update_failed';
      commit(prepared, cfg => {
        if (prewritten) {
          manager.useHandoffPrewrite(id, prewritten);
          prewritten = null;
        }
        jobs = runtime.takeSessionJobs(token);
        if (!manager.replaceForSessionChange(id, cfg, token)) {
          runtime.acceptSessionJobs(token, jobs);
          jobs = null;
          throw new Error('agent became busy during replacement');
        }
        changed = true;
        if (forged || jobs.length) {
          nextRuntime = manager.runtime(id);
          nextToken = nextRuntime.beginSessionChange({ force: true });
          nextRuntime.acceptSessionJobs(nextToken, jobs);
        }
        jobs = null;
      });
      if (forged?.openingHandoffFile) {
        stage = 'switch_failed';
        const switched = nextRuntime.newSession(nextToken, forged.openingHandoffFile, 'wash', previousLocalSessionId);
        if (switched.ok === false) throw new Error(`switch: ${switched.reason}`);
      } else if (forged) {
        stage = 'adopt_failed';
        if (!nextRuntime.adoptSession(forged.sessionId, null, prepared.config.runner, handoffPath)) {
          throw new Error('adopt refused');
        }
        const adopted = nextRuntime.listSessions().sessions.find(entry => entry.sessionId === forged.sessionId);
        if (!adopted) throw new Error('adopted session not listed');
        stage = 'switch_failed';
        const switched = nextRuntime.switchSession(adopted.localSessionId, 'wash', nextToken, previousLocalSessionId);
        if (!switched.ok) throw new Error(`switch: ${switched.reason}`);
      }
      if (crossedAccount && !forged) {
        stage = 'switch_failed';
        freshSessionAfterCross(manager, id, previousLocalSessionId);
      }
      // 换定了：写交接的那段会话（旧 localSessionId）把交接文件和「## 标题」记到
      // 自己名下。账在新 runtime 上——替换时 session 文件整份带过去了。
      recordHandoff(nextRuntime, previousLocalSessionId, handoffPath, handoffTitleNames, handoffTitleFromParts);
      afterReplace(id);
      switchedWithHandoff = handoffPath !== null;
      if (relayed) request.relay.switched(id, request.to.model || '默认模型', relayed);
      return { ok: true, status: 200, carried, reason, crossedAccount };
    } catch (error) {
      if (closed) return refused(500, 'failed');
      manager._say('warn', `brain switch ${stage}: ${error.message}`, { agent: id });
      if (changed) {
        request.relay?.failed(id, '没能切换到新会话', error);
        if (nextRuntime?.sessionId) nextRuntime.newSession(nextToken, null, 'new', previousLocalSessionId);
        afterReplace(id);
        return { ok: true, status: 200, carried: 'none', reason: stage };
      }
      return refused(500, stage);
    } finally {
      if (!closed) {
        if (prewritten) manager.discardHandoffPrewrite(id, 'brain switch ended');
        if (jobs && !changed) runtime.acceptSessionJobs(token, jobs);
        if (changed) nextRuntime?.endSessionChange(nextToken);
        else runtime.endSessionChange(token);
      }
      finishHandoffEntries(manager, config, fsImpl, entriesPath, switchedWithHandoff);
    }
  }

  async function run(request, runtime, token) {
    active.add(request.id);
    try {
      const result = await perform(request, runtime, token);
      if (result.ok && request.by === 'manual') cancel(request.id, 'superseded');
      publish(request, result);
      return result;
    } finally {
      active.delete(request.id);
      if (!closed && pending.has(request.id)) checkpoint(request.id, manager.instances.get(request.id));
    }
  }

  function stillPlanned(id, runtime, early) {
    if (manager.instances.get(id) !== runtime || runtime.sessionId !== early.sessionId) return false;
    const brain = windowBrain(manager.get(id));
    return brain.runner === early.brain.runner
      && (brain.provider || null) === (early.brain.provider || null)
      && (brain.model || null) === (early.brain.model || null);
  }

  async function switchManual(id, body, options = {}) {
    if (closed) return refused(500, 'failed');
    const carry = body && typeof body === 'object' ? body.carry : undefined;
    if (carry !== undefined && carry !== 'handoff' && carry !== 'transcribe') {
      return refused(400, 'invalid_carry');
    }
    const fields = withoutCarry(body);
    const candidate = prepare(id, fields);
    if (!candidate.ok) return candidate;
    const idle = manager.canReplace(id);
    let runtime = manager.instances.get(id);
    const held = heldForSwitch(runtime, true);
    const heldOnlyByWashLock = held && !heldForSwitch(runtime, false);
    if (active.has(id) || (!held && !idle) || manager.companionActive()?.relaying(id)
        || (held && !runtime.canBeginSessionChange({ force: true }))) {
      return refused(409, 'agent_busy');
    }
    const prepared = validate(candidate);
    if (!prepared.ok) return prepared;
    if (carry === 'transcribe' && !runtime) {
      if (!manager.prepareReplace(id)) return refused(409, 'agent_busy');
      runtime = manager.instances.get(id);
    }
    const early = carry === 'transcribe' ? await transcribeEarlyPlan({
      manager, fsImpl, windowSize: deps.windowSize, id, prepared, runtime, collected: false,
    }) : null;
    if (early?.refusal) return refused(early.refusal.status, early.refusal.reason);
    if (early && !stillPlanned(id, runtime, early)) return refused(409, 'agent_busy');
    const change = lock(id, runtime, true);
    if (!change) return refused(409, 'agent_busy');
    return run({ id, body: fields, by: 'manual', transcribe: carry === 'transcribe',
      relay: carry === undefined ? manager.companionActive()?.relayFor(id) || null : null,
      plan: early?.plan, hasContent: early?.hasContent,
      timeoutMs: options.timeoutMs ?? MANUAL_TIMEOUT_MS,
      from: windowBrain(manager.get(id)), to: windowBrain(prepared.config),
      idle: idle || heldOnlyByWashLock,
      quotaHeld: runtime?.status().humanReviewHold?.reason === 'quota' }, change.runtime, change.token);
  }

  async function switchCollected(id, body) {
    if (closed) return refused(500, 'failed');
    if (manager.get(id)?.side?.collected !== true) return refused(409, 'agent_busy');
    const prepared = prepareTarget(id, body);
    if (!prepared.ok) return prepared;
    const runtime = manager.runtime(id);
    const early = await transcribeEarlyPlan({
      manager, fsImpl, windowSize: deps.windowSize, id, prepared, runtime, collected: true,
    });
    if (early.refusal) return refused(early.refusal.status, early.refusal.reason);
    if (manager.get(id)?.side?.collected !== true || !stillPlanned(id, runtime, early)) {
      return refused(409, 'agent_busy');
    }
    const idle = manager.canReplace(id);
    const change = lock(id, runtime, true);
    if (!change) return refused(409, 'agent_busy');
    return run({ id, body, by: 'manual', transcribe: true, forbidHandoff: true,
      plan: early.plan, hasContent: early.hasContent, timeoutMs: MANUAL_TIMEOUT_MS,
      from: windowBrain(manager.get(id)), to: windowBrain(prepared.config), idle,
      quotaHeld: runtime.status().humanReviewHold?.reason === 'quota' }, change.runtime, change.token);
  }

  function queue(id, body, options) {
    if (closed) return { ok: false, reason: 'failed' };
    const prepared = prepareTarget(id, body);
    if (!prepared.ok) return { ok: false, reason: prepared.reason };
    if (manager.get(id).side?.collected) return { ok: false, reason: 'collected' };
    if (!capabilitiesFor(prepared.config.runner).resume) return { ok: false, reason: 'unsupported' };
    const from = windowBrain(manager.get(id));
    const to = windowBrain(prepared.config);
    if (sameBrain(from, to)) return { ok: false, reason: 'same_brain' };
    const runtime = manager.instances.get(id), hold = holdRefusalCode(runtime), idle = manager.canReplace(id);
    if (hold) return { ok: false, reason: hold };
    cancel(id, 'superseded');
    pending.set(id, { id, body: JSON.parse(JSON.stringify(body)), by: options.by,
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS, from, to,
      idle, quotaHeld: runtime?.status().humanReviewHold?.reason === 'quota' });
    checkpoint(id, runtime);
    return { ok: true, queued: true, memoryOnly: true };
  }

  function checkpoint(id, runtime) {
    if (closed || !pending.has(id)) return;
    if (!manager.get(id)) return cancel(id, 'removed');
    if (manager.get(id).side?.collected) return cancel(id, 'collected');
    const hold = holdRefusalCode(runtime);
    if (hold) return cancel(id, hold);
    if (active.has(id) || manager.instances.get(id) !== runtime) return;
    const request = pending.get(id);
    const prepared = prepareTarget(id, request.body);
    if (!prepared.ok) return cancel(id, prepared.reason);
    if (sameBrain(windowBrain(manager.get(id)), windowBrain(prepared.config))) return cancel(id, 'same_brain');
    const change = lock(id, runtime);
    if (!change) return;
    pending.delete(id);
    void run(request, change.runtime, change.token);
  }

  function cancelQueued(id) {
    const cancelled = pending.has(id);
    if (cancelled) cancel(id, 'cancelled');
    return active.has(id) ? { ok: false, reason: 'running', cancelled } : { ok: true, cancelled };
  }

  function onRemoved({ agent }) { cancel(agent, 'removed'); last.delete(agent); }
  function onCollect({ agent, phase }) { if (phase === 'start') cancel(agent, 'collected'); }
  function destroy() {
    closed = true;
    pending.clear(); active.clear(); last.clear();
    manager.off('agent:removed', onRemoved);
    manager.off('side:collect', onCollect);
    manager.off('manager:destroy', destroy);
  }
  manager.on('agent:removed', onRemoved);
  manager.on('side:collect', onCollect);
  manager.on('manager:destroy', destroy);
  require('./brain-switch-wake').createBrainSwitchWake({ manager });
  return { queue, switchManual, switchCollected, cancel: cancelQueued, checkpoint, lastFor: id => last.get(id) || null };
}

module.exports = { createBrainSwitch, MANUAL_TIMEOUT_MS };
