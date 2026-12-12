'use strict';

const { todoReminder } = require('./todo-state');
const { externalTurnStarted } = require('./auto-wash-pause');

const heldFlows = new WeakMap();

function pending(queue) {
  return queue.some(job => job._restartReplay?.replayed);
}

function enqueue(queue, job) {
  if (pending(queue)) queue.push(job);
  else queue.unshift(job);
}

function withInterjections(queue, jobs) {
  if (pending(queue)) return [queue[0], ...jobs, ...queue.slice(1)];
  return [...queue.filter(job => job.opts.prepend), ...jobs, ...queue.filter(job => !job.opts.prepend)];
}

function observe(job, signal) {
  const snapshot = job?._restartReplay;
  if (!snapshot || signal.outsideTurn) return;
  if (signal.type === 'tool' || signal.type === 'approval'
      || (signal.type === 'flow' && signal.kind === 'raw')) snapshot.safe = false;
}

function snapshotPrompt(runtime, job) {
  const skipReminder = job.opts.verbatim
    || (typeof job.opts.source === 'string' && job.opts.source.startsWith('meeting:'));
  const shellBriefing = runtime._shellBriefing(job);
  const reminder = skipReminder ? null : todoReminder(runtime.todoState, job.localSessionId);
  const fabricatedNote = runtime._fabricatedOpenerNote(job);
  const backgroundNote = runtime.backgroundLedger.recovery.snapshot(job.opts);
  const prefixes = [shellBriefing, reminder?.position === 'before' && reminder.text,
    fabricatedNote?.reminder, backgroundNote?.reminder].filter(Boolean);
  const text = job.opts.composeMessage ? job.opts.composeMessage() : job.message;
  let prompt = prefixes.length ? `${prefixes.join('\n\n')}\n\n${text}` : text;
  if (reminder?.position === 'after') prompt += `\n\n${reminder.text}`;
  return {
    prompt,
    attachments: job.opts.attachments, fabricatedNote, backgroundNote,
    safe: typeof text === 'string', replayed: false, accepted: false, notified: false,
  };
}

function accept(runtime) {
  const job = runtime.currentJob;
  const snapshot = job?._restartReplay;
  if (snapshot && !snapshot.accepted) {
    snapshot.accepted = true;
    runtime._consumeTurnPrefixes(job, snapshot);
    job.opts.onPromptAccepted?.(job.localSessionId, job._turn.id);
  }
}

function notifyWritten(job, snapshot, args) {
  if (!snapshot.notified) {
    snapshot.notified = true;
    job.opts.onPromptWritten?.(...args);
  }
}

function consumePrefixes(runtime, job, snapshot) {
  const saved = runtime.backgroundLedger.recovery.consume(snapshot.backgroundNote);
  runtime._fabricatedOpener.consume(snapshot.fabricatedNote);
  runtime._retractRuntime.consumeShellBriefing(job);
  return saved;
}

function write(runtime, job) {
  if (!job._restartReplay) job._restartReplay = snapshotPrompt(runtime, job);
  const snapshot = job._restartReplay;
  runtime.runner.setPromptSource?.(job.opts);
  externalTurnStarted(runtime);
  runtime._writeMessage(snapshot.prompt, snapshot.attachments,
    (...args) => notifyWritten(job, snapshot, args));
}

function eligible(runtime, job) {
  const snapshot = job?._restartReplay;
  return snapshot?.safe && !snapshot.replayed && !job._chunks.length
    && !runtime._stdoutBuf.trim()
    && !job._turn.items.some(item => item.type === 'text' && item.text)
    && !job._interrupted && !job.opts.sessionChangeToken
    && runtime.runner.toolExecutionMayPrecedeSignal === false
    && job._loginFailureGeneration === undefined && job._loginExitGeneration === undefined
    && !runtime._login?.locked();
}

function flushFlow(runtime) {
  const flow = heldFlows.get(runtime);
  if (!flow) return;
  heldFlows.delete(runtime);
  runtime._emitFlow(flow);
}

function discardFlow(runtime) {
  heldFlows.delete(runtime);
}

function emitFlow(runtime, flow) {
  if (flow.kind === 'error' && runtime.currentJob
      && runtime._loginFailureRecovery?.matches?.(flow.text)) {
    if (!heldFlows.has(runtime)) heldFlows.set(runtime, flow);
    return;
  }
  runtime._emitFlow(flow);
}

function queueReplay(runtime, job, detail) {
  job._restartReplay.replayed = true;
  job._turnEndLogged = false;
  runtime._finalizeTurnRecord(job, undefined, true);
  runtime._logTurnEnd(job, 'restarted', `${detail}; replay queued once`);
  runtime.currentJob = null;
  runtime.queue.unshift(job);
  runtime._emitQueueUpdate();
  return true;
}

function recover(runtime, outcome, detail, partialDetail = detail) {
  const job = runtime.currentJob;
  if (!eligible(runtime, job)) return settle(runtime, outcome, detail, partialDetail);
  return queueReplay(runtime, job, detail);
}

function beforeExit(runtime, detail) {
  if (eligible(runtime, runtime.currentJob)) recover(runtime, 'process-lost', `${detail} mid-turn`);
  runtime._requeueInterjections(detail);
}

function abort(runtime, origin) {
  const event = { agent: runtime.name, origin };
  if (!runtime._activeTurn() || !['busy', 'waiting_approval'].includes(runtime.state)) {
    runtime.emit('abort', { ...event, pendingOnly: true });
    return { ok: false, reason: 'idle' };
  }
  if (typeof runtime.runner.abort !== 'function') return { ok: false, reason: 'unsupported' };
  if (!runtime.proc) return { ok: false, reason: 'idle' };
  const turn = runtime._activeTurn();
  if (turn) Object.assign(turn, { _interrupted: true, _interruptedBy: origin });
  runtime.emit('abort', event);
  runtime._cancelApprovals();
  runtime._setState('busy');
  runtime.runner.abort(runtime.proc);
  return { ok: true };
}

function releaseWashStop(runtime) {
  const released = runtime._sessionChangeLock.releaseWashStop();
  if (released) runtime._drainQueue();
  return released;
}

function stop(runtime) {
  const jobs = runtime.queue.filter(job => job._restartReplay?.replayed);
  runtime.queue = runtime.queue.filter(job => !job._restartReplay?.replayed);
  if (jobs.length) runtime._emitQueueUpdate();
  for (const job of jobs) {
    const error = new Error('process stopped mid-turn');
    Object.assign(error, { reported: true, interrupted: 'process-lost' });
    runtime._attachTurnError(error, job);
    job.reject(error);
  }
  return settle(runtime, 'process-lost', 'process stopped mid-turn');
}

function settle(runtime, outcome, detail, partialDetail = detail) {
  if (!runtime.currentJob) return false;
  const job = runtime.currentJob;
  const partial = job._chunks.join('');
  if (partial && job.opts.source !== 'background') {
    const turn = runtime._finalizeTurnRecord(job, partial, true);
    runtime._logTurnEnd(job, outcome, `${partialDetail} after incomplete output`);
    const result = {
      text: partial, partial: true, turn, sessionId: runtime.sessionId,
      ...(job.opts.source === 'dm' || job.opts.source === 'group'
        ? { localSessionId: job.localSessionId } : {}),
    };
    runtime._emitGroupPartialDone(job, result);
    job.resolve(result);
  } else {
    const error = new Error(`${detail}${partial ? ' after incomplete output' : ''}`);
    Object.assign(error, { reported: true, interrupted: outcome });
    runtime._attachTurnError(error, job);
    runtime._logTurnEnd(job, outcome, error.message);
    job.reject(error);
  }
  runtime.currentJob = null;
  return true;
}

function replayRecovered(runtime, job) {
  discardFlow(runtime);
  queueReplay(runtime, job, 'login refreshed');
  if (runtime.proc) runtime._drainQueue();
  else runtime.start();
}

function failRecovered(runtime, job, message) {
  flushFlow(runtime);
  const text = message || '登录失效了，请重新登录。';
  job._loginRecoveryMessage = text;
  job._turnEndLogged = false;
  runtime._logTurnEnd(job, 'failed', text, { loginRecovery: 'failed' });
  const error = new Error(text);
  error.reported = true;
  runtime._attachTurnError(error, job);
  job.reject(error);
  runtime._finishTurnState();
}

function settleLoginRecovery(runtime, job, attempt, result) {
  runtime._loginRecoveryPending = false;
  if (runtime._destroyed || runtime._stopping) {
    job.reject(new Error(job._loginRecoveryMessage || 'login recovery stopped'));
    return;
  }
  if (result?.ok) replayRecovered(runtime, job);
  else failRecovered(runtime, job, result?.message || attempt.message);
}

function recoverLoginFailure(runtime, job, signal) {
  if (!job || job._loginRecoveryAttempted) return false;
  if (typeof runtime._loginFailureRecovery !== 'function') return false;
  if (!eligible(runtime, job)) return false;
  let attempt;
  try {
    attempt = runtime._loginFailureRecovery(job, signal.message);
  } catch {
    return false;
  }
  if (!attempt?.done) return false;
  job._loginRecoveryAttempted = true;
  job._loginRecoveryMessage = attempt.message || job._loginRecoveryMessage;
  runtime._loginRecoveryPending = true;
  Promise.resolve(attempt.done).then(
    result => settleLoginRecovery(runtime, job, attempt, result),
    () => settleLoginRecovery(runtime, job, attempt, { ok: false }),
  );
  return true;
}

function settleFailedTurn(runtime, job, signal) {
  if (recoverLoginFailure(runtime, job, signal)) return;
  flushFlow(runtime);
  const loginFailure = job._loginRecoveryAttempted === true
    && runtime._loginFailureRecovery?.matches?.(signal.message) === true;
  const message = loginFailure ? job._loginRecoveryMessage : signal.message;
  const error = new Error(message);
  if (signal.code) error.code = signal.code;
  if (signal.reported) error.reported = true;
  runtime._attachTurnError(error, job);
  runtime._logTurnEnd(job, 'failed', message,
    loginFailure ? { loginRecovery: 'failed' } : undefined);
  job.reject(error);
  runtime._finishTurnState();
}

module.exports = {
  enqueue, withInterjections, observe, write, accept, consumePrefixes, recover,
  beforeExit, settle, stop, abort, releaseWashStop, recoverLoginFailure, settleFailedTurn, emitFlow,
};
