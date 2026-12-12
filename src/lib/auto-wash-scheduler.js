const washSession = require('./session-wash');
const { capabilitiesFor, washProfileFor } = require('./runners');
const {
  autoWashSettings, thresholdReached, prewriteThresholdReached, autoWashAttempted, washLimit,
} = require('./auto-wash');
const { BACKGROUND_HOLD_CALLER } = require('./session-change-lock');
const { autoWashBlocked, watchAutoWashPause } = require('./auto-wash-pause');

class AutoWashScheduler {
  constructor(manager) {
    this.manager = manager;
    this.checks = new WeakSet();
    this.backgroundHolds = new WeakMap();
    this.washStops = new WeakMap();
  }

  watch(id, runtime) {
    const manager = this.manager;
    watchAutoWashPause(manager, id, runtime);
    runtime.on('session-change:end', () => {
      manager._brainSwitch?.checkpoint(id, runtime);
      runtime.rotateCheckpoint?.(manager);
      manager._scheduleAutoWash(id, runtime);
    });
    for (const event of ['state', 'context', 'queue:update', 'compaction', 'session', 'session:reset', 'rotate:request']) {
      runtime.on(event, () => {
        if (event === 'session' || event === 'session:reset') {
          manager._handoffPrewrites.get(id)?.invalidateSession('会话已变');
        }
        manager._scheduleAutoWash(id, runtime);
      });
    }
    runtime.on('background-task', payload => {
      if (payload?.action === 'finished') manager._scheduleAutoWash(id, runtime);
    });
  }

  schedule(id, runtime) {
    if (this.checks.has(runtime)) return;
    this.checks.add(runtime);
    queueMicrotask(() => {
      this.checks.delete(runtime);
      const manager = this.manager;
      if (this.stoppedBeforeSchedule(id, runtime)) return;
      const prewrite = manager._handoffPrewrites.get(id);
      prewrite?.reconcile(runtime);
      const status = runtime.status();
      this.reconcileReminder(id, runtime, status, prewrite);
      this.armStop(id, runtime, status);
      if (!runtime.currentSessionHasContent()) {
        this.noteWashStopped(id, runtime, status, 'the session has no content yet');
        return runtime.rotateCheckpoint?.(manager);
      }
      const washLocked = runtime.washLocked?.() === true;
      const { autoWash, autoWashActive } = autoWashSettings(runtime.cfg);
      const capabilities = capabilitiesFor(runtime.cfg.runner, runtime.cfg.acp?.provider);
      const hasWashStop = !!washProfileFor(runtime.cfg).WashStop;
      const reserveTokens = capabilities.compactionCount && autoWash.by === 'compactions'
        ? manager._compactionReserveTokens(runtime.cfg)
        : undefined;
      const canPrewrite = hasWashStop
        || (runtime.state === 'idle' && runtime.canArchive());
      if (capabilities.handoffPrewrite && prewrite && !washLocked && canPrewrite
          && prewriteThresholdReached(runtime.cfg, status, reserveTokens)) prewrite.start(runtime);
      if (runtime.state !== 'idle' || !runtime.canArchive()) {
        this.noteBackgroundHold(id, runtime, status, washLocked, prewrite);
        this.noteWashStopped(id, runtime, status, 'blocked');
        return runtime.state === 'stopped' && runtime.canArchive()
          && runtime.rotateCheckpoint?.(manager);
      }
      this.backgroundHolds.delete(runtime);
      if (washLocked) runtime.rotateCheckpoint?.(manager);
      const notDue = whyWashNotDue(runtime, status, washLocked, prewrite);
      if (notDue) {
        this.noteWashStopped(id, runtime, status, notDue);
        return washLocked || runtime.rotateCheckpoint?.(manager);
      }
      const prewriteReady = autoWashActive && autoWash.by === 'compactions'
        && prewrite?.isReady(runtime);
      if (prewriteReady) {
        const message = '按压缩次数换窗：交接预写已就绪，窗口空闲，开始换窗';
        manager._say('info', message, { agent: id });
        manager.emit('log', { kind: 'log', agent: id, message, pairedWithFlow: true });
      }
      this.washStops.delete(runtime);
      washSession(manager, id, {
        auto: true,
        onProgress: event => manager.emit('wash', { agent: id, ...event }),
      }).catch(error => {
        const message = `automatic wash failed: ${error.message}`;
        manager.emit('log', { kind: 'log', agent: id, message, pairedWithFlow: true });
        manager.emit('flow', {
          agent: id, kind: 'process-error', text: message, ts: new Date().toISOString(),
          turn: false, showInConversation: true,
        });
      });
    });
  }

  reconcileReminder(id, runtime, status, prewrite) {
    if (this.manager.instances.get(id) !== runtime || !washProfileFor(runtime.cfg).WashReminder) return;
    const due = whyWashNotDue(runtime, status, runtime.washLocked?.() === true, prewrite) === null;
    try { runtime.armWashLine?.(null, due); }
    catch (error) {
      this.manager._say('error', `automatic wash reminder failed: ${error.message}`, { agent: id });
    }
  }

  stoppedBeforeSchedule(id, runtime) {
    if (this.manager.instances.get(id) !== runtime) return true;
    const reason = autoWashBlocked(runtime) || (runtime.sessionChangeActive === true ? 'the window is changing session'
      : runtime.rotationPerforming?.() === true ? 'the window is rotating'
      : runtime.humanReviewHeld?.() === true ? 'a human is holding the window' : null);
    if (!reason) return false;
    this.noteWashStopped(id, runtime, runtime.status(), reason);
    return true;
  }

  noteWashStopped(id, runtime, status, reason) {
    const pending = runtime.washStopPending?.() === true;
    if (!pending && !thresholdReached(runtime.cfg, status)) {
      this.washStops.delete(runtime);
      return;
    }
    const [key, detail] = washStopDetail(runtime, status, reason);
    if (this.washStops.get(runtime) === key) return;
    this.washStops.set(runtime, key);
    this.manager._say?.('info', `automatic wash not started: ${detail}`, { agent: id });
  }

  noteBackgroundHold(id, runtime, status, washLocked, prewrite) {
    if (runtime.state !== 'idle' || !autoWashSettings(runtime.cfg).autoWashActive) return;
    if (!runtime.backgroundTaskCount() || !runtime.canArchive({ backgroundTasks: false })) return;
    if (whyWashNotDue(runtime, status, washLocked, prewrite)) return;
    const hold = this.backgroundHolds.get(runtime)
      || { told: new Set(), toldJobs: new Set(), sending: false, recheck: false, unwritten: 0 };
    this.backgroundHolds.set(runtime, hold);
    if (hold.sending) {
      hold.recheck = true;
      return;
    }
    const { tasks } = runtime.readBackgroundTasks();
    const fresh = runtime.washStopPending?.() === true
      ? runtime.queue.filter(job => !job.opts?.piBackgroundWake && job.opts?.caller !== BACKGROUND_HOLD_CALLER
          && !hold.toldJobs.has(job))
      : [];
    if (tasks.every(task => hold.told.has(task.taskId)) && !fresh.length) return;
    hold.sending = true;
    this.tellBackgroundHold(id, runtime, hold, tasks, fresh);
  }

  tellBackgroundHold(id, runtime, hold, tasks, fresh) {
    let written = false;
    const onPromptWritten = (_agent, error) => {
      if (error) return;
      written = true;
      for (const task of tasks) hold.told.add(task.taskId);
      for (const job of runtime.queue) {
        if (!job.opts?.piBackgroundWake && job.opts?.caller !== BACKGROUND_HOLD_CALLER) hold.toldJobs.add(job);
      }
    };
    const tool = capabilitiesFor(runtime.cfg.runner).backgroundStopTool;
    const message = fresh.length && tasks.every(task => hold.told.has(task.taskId))
      ? backgroundHoldReminderMessage(tasks, runtime.queue.filter(
        job => !job.opts?.piBackgroundWake && job.opts?.caller !== BACKGROUND_HOLD_CALLER).length, tool)
      : backgroundHoldMessage(tasks, tool);
    Promise.resolve()
      .then(() => this.manager.sendBackgroundMessage(id, message, {
        showReply: true, caller: BACKGROUND_HOLD_CALLER, announceWhenWritten: true, onPromptWritten,
      }))
      .then(() => { if (!written) throw new Error('the turn ended before the notice was written'); })
      .catch(error => {
        if (!written) this.manager._say('warn', `background hold notice failed: ${error.message}`, { agent: id });
      })
      .finally(() => {
        hold.sending = false;
        hold.unwritten = written ? 0 : hold.unwritten + 1;
        const recheck = hold.recheck;
        hold.recheck = false;
        if (recheck && hold.unwritten < 2) this.schedule(id, runtime);
      });
  }

  armStop(id, runtime, status) {
    if (!washProfileFor(runtime.cfg).WashStop) return;
    if (runtime.washStopPending?.() === true) return;
    const { autoWash, autoWashActive } = autoWashSettings(runtime.cfg);
    const line = washLimit(runtime.cfg, status);
    try { runtime.armWashLine?.(line); }
    catch (error) {
      this.manager._say('error', `automatic wash line failed: ${error.message}`, { agent: id });
    }
    if (!autoWashActive || runtime.state !== 'busy') return;
    if (autoWash.by === 'compactions' && !runtime.currentSessionHasContent()) return;
    const arm = autoWash.by === 'tokens'
      ? Number.isFinite(status.context?.tokens) && status.context.tokens >= autoWash.limit
      : Number.isFinite(status.compactions) && status.compactions === autoWash.limit - 1;
    if (!arm) return;
    try { runtime.armWashStop?.(autoWash.by === 'tokens' ? 'step' : 'compaction'); }
    catch (error) {
      this.manager._say('error', `automatic wash stop gate failed: ${error.message}`, { agent: id });
    }
  }
}

function whyWashNotDue(runtime, status, washLocked, prewrite) {
  if (autoWashAttempted(runtime)) return 'this session already tried a wash';
  if (washLocked) return null;
  const { autoWash, autoWashActive } = autoWashSettings(runtime.cfg);
  if (runtime.washStopPending?.() === true) return null;
  if (!autoWashActive) return 'automatic wash is off';
  if (autoWash.by === 'compactions' && prewrite?.isReady(runtime) === true) return null;
  if (thresholdReached(runtime.cfg, status)) return null;
  return 'the window is under its wash line';
}

function washStopDetail(runtime, status, reason) {
  if (reason !== 'blocked') return [reason, reason];
  if (runtime.state !== 'idle') return [`blocked at ${runtime.state}`, `the window is ${runtime.state}`];
  return ['blocked', `the window cannot archive (${runtime.backgroundTaskCount()} background task(s), `
    + `${status.queueLength ?? 0} queued message(s))`];
}

function clock(iso) {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '';
  return `，${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')} 起`;
}

function backgroundHoldLines(tasks) {
  return tasks.map(task => {
    const what = String(task.description || task.name || task.subagentType || '没写说明').replace(/\s+/g, ' ');
    const label = what.length > 80 ? `${what.slice(0, 79)}…` : what;
    return `- ${label}（${task.kind}，任务号 ${task.taskId}${clock(task.startedAt)}）`;
  });
}

function backgroundHoldMessage(tasks, tool) {
  return [
    `【App 的提醒，不是她说的话】这扇窗到了该换新会话的时候，但还有 ${tasks.length} 个后台任务在跑；换会话会把它们丢掉，所以先不换：`,
    ...backgroundHoldLines(tasks),
    `还要的就等它跑完，跑完会自己换；不要的现在用 ${tool} 停掉，停完这一轮说完就换。没人会替你停，也不会到点硬换。`,
  ].join('\n');
}

function backgroundHoldReminderMessage(tasks, queued, tool) {
  return [
    `【App 的提醒，不是她说的话】这扇窗还在等后台任务跑完才换新会话；这期间又有消息进来，现在排着 ${queued} 份，要到新会话里才收得到：`,
    ...backgroundHoldLines(tasks),
    `任务还要就接着等，跑完会自己换；不要了现在用 ${tool} 停掉，停完这一轮说完就换。没人会替你停，也不会到点硬换。`,
  ].join('\n');
}

module.exports = AutoWashScheduler;
