'use strict';

const { selectMouseWindow } = require('./mouse-window-target');
const { threadActor } = require('./identity');
const { threadSideWindow } = require('./thread-side-window');

const OPEN_WINDOW_STATES = new Set(['idle', 'unspawned', 'stopped']);
const DONE_THREAD_STATES = new Set(['done', '完成']);

function createThreadWatcher({
  watches,
  threads,
  manager,
  dispatcher,
  homeBridge = null,
  say = () => {},
  now = () => new Date(),
  intervalMs = 60_000,
  clock = { setInterval, clearInterval },
}) {
  let active = false;
  let ticking = false;
  let timer = null;
  const delivering = new Set();
  const queued = new Set();

  function ownerWindows(owner) {
    return manager.list().filter((window) => window.transport === 'local'
      && (homeBridge ? window.workspaceIdentity?.id === owner : threadActor(manager, window.id) === owner));
  }

  function selectedWindow(watch) {
    const windows = ownerWindows(watch.owner);
    return threadSideWindow(windows, watch.thread) || selectMouseWindow(windows, manager);
  }

  function eligible(window) {
    if (!window || window.transport !== 'local') return false;
    let status;
    try { status = manager.status()[window.id]; } catch { return false; }
    if (!OPEN_WINDOW_STATES.has(status?.state) || status.queueLength !== 0 || status.washLocked) return false;
    try { return !homeBridge?.delivery?.hasPending?.(window.id); } catch { return false; }
  }

  async function readThread(name) {
    try {
      const row = await threads.getThread(name);
      if (row) return { row };
      return homeBridge ? { unavailable: true } : { gone: true };
    } catch (error) {
      if (homeBridge && error.statusCode === 404) return { gone: true };
      throw error;
    }
  }

  function stopForThread(watch, thread) {
    const why = thread.gone ? 'thread_gone'
      : thread.row?.archived_at || thread.row?.archivedAt ? 'thread_archived'
      : DONE_THREAD_STATES.has(thread.row?.status) ? 'thread_done'
      : null;
    if (!why) return null;
    const stopped = watches.stop(watch.id, watch.state, why);
    if (stopped) say('info', `盯梢停了：线「${watch.thread}」（${why}）`);
    return stopped;
  }

  function reminderText(watch, thread) {
    const next = String(thread.next || '').trim() || '（还没写）';
    return `【App 的提醒，不是她说的话】盯梢到了：线「${watch.thread}」。等的是：${watch.waiting_for}。下一步：${next}。`;
  }

  function fresh(watch, pendingText) {
    if (!active || !watches.pendingMatches(watch.id, pendingText)) {
      return { skip: true, reason: 'thread_watch_stale' };
    }
    return null;
  }

  async function deliver(watch) {
    if (!active || !watch.pending_text || delivering.has(watch.id) || queued.has(watch.id)) return;
    const window = selectedWindow(watch);
    if (!eligible(window)) return;
    delivering.add(watch.id);
    let started = false;
    let failed = false;
    let acceptedWindow = null;
    const reportStart = () => {
      if (started && acceptedWindow) {
        say('info', `盯梢递出了：线「${watch.thread}」→ 窗口「${acceptedWindow.displayName || acceptedWindow.id}」（${acceptedWindow.id}）`);
      }
    };
    try {
      const result = await dispatcher.deliverDirect(window.id, watch.pending_text, {
        showReply: true,
        delivery: 'watch',
        caller: 'watch',
        reportFailure: () => {
          failed = true;
          queued.delete(watch.id);
        },
        freshness: () => fresh(watch, watch.pending_text),
        onAccepted: ({ id }) => {
          acceptedWindow = manager.get(id);
          reportStart();
        },
        onStart: () => {
          const done = watches.complete(watch.id, watch.pending_text);
          if (!done) throw Object.assign(new Error('thread_watch_not_firing'), { code: 'thread_watch_not_firing' });
          queued.delete(watch.id);
          started = true;
          reportStart();
        },
      });
      if (result?.skipped === 'queued' && !failed && watches.pendingMatches(watch.id, watch.pending_text)) queued.add(watch.id);
      if (!result?.skipped && watches.pendingMatches(watch.id, watch.pending_text)) {
        say('warn', `盯梢没开始，待递保留：线「${watch.thread}」`);
      }
    } catch (error) {
      say('warn', `盯梢递话失败，待递保留：线「${watch.thread}」（${error.code || error.message}）`);
    } finally {
      delivering.delete(watch.id);
    }
  }

  async function processWatch(snapshot) {
    const thread = await readThread(snapshot.thread);
    if (!active) return;
    if (thread.unavailable) {
      say('warn', `盯梢读不到线，待下一拍：线「${snapshot.thread}」`);
      return;
    }
    if (stopForThread(snapshot, thread)) return;
    if (snapshot.state === 'active') {
      if (Date.parse(snapshot.fire_at) > now().getTime()) return;
      const firing = watches.fire(snapshot.id, reminderText(snapshot, thread.row));
      if (!firing) return;
      say('info', `盯梢到点：线「${snapshot.thread}」`);
      void deliver(firing);
      return;
    }
    const firing = watches.get(snapshot.id);
    if (firing?.state !== 'firing') return;
    void deliver(firing);
  }

  async function tick() {
    if (!active || ticking) return;
    ticking = true;
    try {
      for (const watch of watches.workRows()) {
        if (!active) break;
        try { await processWatch(watch); }
        catch (error) {
          say('warn', `盯梢这一行失败：线「${watch.thread}」（${error.code || error.message}）`);
        }
      }
    } catch (error) {
      say('warn', `盯梢这一拍失败（${error.code || error.message}）`);
    } finally {
      ticking = false;
    }
  }

  function start() {
    if (active) return;
    active = true;
    void tick();
    timer = clock.setInterval(() => { void tick(); }, intervalMs);
    timer?.unref?.();
  }

  function stop() {
    active = false;
    queued.clear();
    clock.clearInterval(timer);
    timer = null;
  }

  return { start, stop, tick };
}

module.exports = { createThreadWatcher };
