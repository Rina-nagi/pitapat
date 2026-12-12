'use strict';

const planImport = require('../../kit/import/planImport');
const { capabilitiesFor, quotaProfileFor } = require('./runners');
const { spentWindows } = require('./quota-line');
const {
  failure, currentSessionFile, requiredSessionFile, readOldConversation, withTimeout, mechanicalSummary,
} = require('./session-handoff');
const {
  writeHandoffProducts, handoffProductSummary, appendHandoffPointers,
} = require('./handoff-product-write');
const { productsForWindow } = require('./handoff-products');

const WRITE_REASONS = new Set(['held', 'quota', 'timeout', 'no_file', 'invalid_file', 'empty_file', 'stale_file']);

function oldBrainCannotWrite(manager, config, runtime) {
  if (runtime.humanReviewHeld()) return 'held';
  const store = manager.deps?.quotaStore;
  const quota = store?.forWindow(quotaProfileFor(config, runtime.runner.billing));
  return quota && spentWindows(quota, Date.now()).length ? 'quota' : null;
}

async function handoffStage({
  manager, fsImpl, now, appRoot, id, runtime, config, token, timeoutMs, startedAt,
  crossedAccount, isClosed,
}) {
  const deadline = Date.now() + timeoutMs;
  let prewritten = null, products = null, entriesPath = null, summary = null, handoffPath = null,
    handoffTitleNames = [], handoffTitleFromParts = null, reason = null, carried = 'handoff',
    sessionFile = null;
  try { sessionFile = requiredSessionFile(fsImpl, currentSessionFile(fsImpl, config, runtime)); }
  catch { /* The handoff remains useful even when its transcript has gone. */ }
  try {
    if (runtime.startupBlocked()) throw failure('failed');
    if (!oldBrainCannotWrite(manager, config, runtime) || manager.readyHandoffPrewrite(id, runtime)) {
      if (productsForWindow(config).length > 1) {
        prewritten = await manager.takeHandoffPrewrite(id, runtime, deadline);
      } else {
        prewritten = await withTimeout(manager.takeHandoffPrewrite(id, runtime), Math.max(0, deadline - Date.now()));
        if (Date.now() >= deadline) throw failure('timeout');
      }
    }
    if (isClosed()) return { refusal: { status: 500, reason: 'failed' } };
    products = await writeHandoffProducts(manager, config, runtime, {
      fsImpl, now, appRoot, startedAt, sessionFile, prewritten, deadline, sessionChangeToken: token,
      crossedAccount, progress: () => {},
      beforeForeground: () => {
        const blocked = oldBrainCannotWrite(manager, config, runtime);
        if (blocked) throw failure(blocked);
      },
    });
    entriesPath = products.entriesPath;
    if (isClosed()) return { refusal: { status: 500, reason: 'failed' } };
    summary = handoffProductSummary(fsImpl, appRoot, products, sessionFile, crossedAccount);
    handoffPath = products.opening.request.handoffPath;
    handoffTitleNames = products.titles;
    handoffTitleFromParts = products.handoffTitleFromParts;
    carried = products.opening.prewritten ? 'prewrite' : 'handoff';
    if (!sessionFile && capabilitiesFor(config.runner).sessionFile) manager._say('warn', 'brain switch: 上一个会话的完整记录找不到了。', { agent: id });
  } catch (error) {
    if (isClosed()) return { refusal: { status: 500, reason: 'failed' } };
    reason = WRITE_REASONS.has(error.washReason) ? error.washReason : 'failed';
    manager._say('warn', `brain switch handoff ${reason}: ${error.message}`, { agent: id });
    runtime.cancelSessionChangeWork(token, reason);
    if (!products?.pointers.some(pointer => pointer.prewritten)) {
      manager.discardHandoffPrewrite(id, reason);
      prewritten = null;
    }
    carried = 'mechanical';
    handoffPath = null;
    summary = mechanicalSummary({ fsImpl, appRoot, reason, sessionFile, crossedAccount });
    if (products) summary = appendHandoffPointers(fsImpl, appRoot, summary, products.pointers);
  }
  return { carried, reason, summary, handoffPath, entriesPath, handoffTitleNames, handoffTitleFromParts, prewritten };
}

async function transcribeReadiness({ fsImpl, config, prepared, runtime, windowSize }) {
  if (!capabilitiesFor(config.runner).sessionFile
      || !capabilitiesFor(prepared.config.runner).sessionFile) {
    return { refusal: { status: 409, reason: 'transcribe_unsupported' } };
  }
  const conversation = await readOldConversation({ fsImpl, config, runtime });
  if (!conversation) return { refusal: { status: 409, reason: 'transcribe_unreadable' } };
  const { messages } = conversation;
  let contextWindow = null;
  try { contextWindow = await windowSize(prepared.config); } catch { contextWindow = null; }
  if (!Number.isInteger(contextWindow) || contextWindow < 1) {
    return { refusal: { status: 409, reason: 'transcribe_size_unknown' } };
  }
  return { messages, contextWindow };
}

async function transcribeBlockers(input) {
  return (await transcribeReadiness(input)).refusal || null;
}

async function transcribeFits(input) {
  const readiness = await transcribeReadiness(input);
  if (readiness.refusal) return readiness.refusal;
  return planImport(readiness.messages, { contextWindow: readiness.contextWindow }).fits
    ? null : { status: 409, reason: 'transcribe_too_large' };
}

async function transcribeStage(input) {
  const {
    fsImpl, config, prepared, runtime, windowSize, manager, now, appRoot, id, token, timeoutMs,
    startedAt, crossedAccount, isClosed,
  } = input;
  const readiness = await transcribeReadiness({ fsImpl, config, prepared, runtime, windowSize });
  if (readiness.refusal) return readiness;
  const { messages, contextWindow } = readiness;
  const plan = planImport(messages, { contextWindow });
  if (plan.fits) return { carried: 'transcript', reason: null, messages, keepFromIndex: 0, summary: null };
  if (input.forbidHandoff) return { refusal: { status: 409, reason: 'transcribe_too_large' } };
  const stage = await handoffStage({
    manager, fsImpl, now, appRoot, id, runtime, config, token, timeoutMs, startedAt, crossedAccount, isClosed,
  });
  if (stage.refusal) return stage;
  return { ...stage, carried: 'transcript_tail', messages, keepFromIndex: plan.keepFromIndex };
}

function carryStage(input) {
  if (input.relay) {
    return input.relay.forSwitch({ id: input.id, config: input.config, target: input.prepared.config, runtime: input.runtime });
  }
  if (input.transcribe) return transcribeStage(input);
  if (!capabilitiesFor(input.bodyRunner).resume) return { carried: 'none', reason: 'unsupported' };
  return handoffStage(input);
}

module.exports = { carryStage, handoffStage, transcribeBlockers, transcribeFits, transcribeStage };
