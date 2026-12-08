'use strict';

// side-rotate-greeting.js — a forced session rotation is the emergency exit:
// it wipes the session with no wash and no handoff, so a side window wakes up
// not knowing it is one. The rotation marks its new session with a forced
// session:new carrying a queue hold (session-rotate.js); this claims the hold,
// assembles the same opening message the open/resume paths send, delivers it
// as a session-change job — first into the new session — and releases the
// hold when that turn settles, so queued messages drain after it in order.

const briefing = require('./side-briefing');
const { briefingContext } = require('./side-window');
const { mouseNameOf } = require('./identity');

// `say` is a createSay logger: (level, text, {agent, kind}) — call it with a
// real level, or the text is swallowed into level and the line lands empty.
function createSideRotateGreeting({ manager, workspaces, threads, homeBridge = null, say = () => {} }) {
  // id → session-change token, while a greeting still owns the first slot.
  // Releases must hand back the token the caller itself took — a late
  // callback from a first rotation must never drop a second rotation's hold
  // (endSessionChange ignores a non-current token, so exact tokens are safe).
  const held = new Map();
  // Agents currently inside collect(): a forced rotation during that window
  // must stay silent — the collect mark is what "being collected" means before
  // the roster row flips collected=true at the end.
  const collecting = new Set();

  function release(id, token, why) {
    if (token === undefined || held.get(id) !== token) return;
    held.delete(id);
    try {
      if (!manager.runtime(id)?.endSessionChange(token)) {
        say('warn', `副窗 ${id.slice(0, 8)} 开场白的放行锁没能放掉（${why}），队列可能卡住`, { agent: id });
      }
    } catch (error) {
      say('warn', `副窗 ${id.slice(0, 8)} 开场白的放行锁没放出去（${why}：${error.message}）`, { agent: id });
    }
  }

  async function greet(id, token, heldWhenSwitched) {
    const cfg = manager.get(id);
    const workspace = (workspaces || []).find((item) => item.id === cfg.workspace);
    const parent = manager.get(cfg.side?.parent) || { id: cfg.side?.parent || cfg.workspace };
    const ctx = await briefingContext(threads, {
      parent: { ...parent, displayName: mouseNameOf(workspace), homeIdentity: workspace?.homeIdentity },
      branchThread: cfg.side?.branch,
      parentThread: cfg.side?.parentThread,
      sideName: cfg.displayName,
      homeKind: homeBridge?.config?.kind ?? null,
      groupReplyHint: homeBridge?.config?.replyHints?.group,
    });
    // collect() may have fired side:collect while briefingContext was still
    // assembling: the lock (and this greeting's claim on it) is already gone,
    // and sending now could even restart the process collect just stopped.
    if (held.get(id) !== token) return;
    try {
      // No orderRefs: a forced rotation has no triggering message; the thread's
      // orders ride inside the opening message itself, like resume's empty call.
      // The sessionChangeToken makes this the only job the held queue may take.
      // freshness is the dequeue-time gate: a side collected while the
      // greeting still waits must never be delivered.
      await manager.sendBackgroundMessage(id, heldWhenSwitched ? briefing.heldOpeningMessage(ctx) : briefing.openingMessage(ctx),
        { showReply: true, caller: 'side-window', orderRefs: [], sessionChangeToken: token,
          ...(cfg.side?.parentThread ? { threadName: cfg.side.parentThread } : {}),
          freshness: () => manager.get(id)?.side?.collected === true
            ? { skip: true, reason: 'side window collected' } : null });
    } catch (error) {
      say('warn', `副窗 ${id.slice(0, 8)} 强制换会话后的开场白没送到：${error.message}`, { agent: id });
    } finally {
      // Released only after the greeting's own turn settles: ending the lock
      // cancels session-change work, so doing it earlier would kill the
      // greeting turn itself.
      release(id, token, '开场白结算');
    }
  }

  manager.on('session:new', ({ agent, forced, hold, heldWhenSwitched }) => {
    if (!agent || forced !== true || !hold) return;
    const cfg = manager.get(agent);
    // A held session:new only ever marks a live side window (session-rotate
    // takes the hold there and nowhere else), so the hold itself is the gate.
    if (!cfg || cfg.side?.collected === true || collecting.has(agent)) return;
    const token = hold.take();
    if (token === null || token === undefined) return;
    held.set(agent, token);
    greet(agent, token, heldWhenSwitched === true).catch((error) => {
      say('warn', `副窗 ${agent.slice(0, 8)} 强制换会话后的开场白没拼出来：${error.message}`, { agent });
      release(agent, token, '拼装失败');
    });
  });

  // The fresh process gave up before the greeting could be delivered — the
  // send would wait forever, so free the queue by hand. Only the hold this
  // module recorded for that window is released, never a newer one.
  // gave-up carries no token, so the lookup is by window. Both producers are
  // self-gating: the handshake only fires while the replacement process is
  // still starting (its greeting owns this hold); the watchdog needs a
  // follow-up turn running, which a held queue never admits.
  manager.on('gave-up', ({ agent }) => { if (agent) release(agent, held.get(agent), '新进程起不来'); });

  // collect() emits this before anything else: the queued greeting (still
  // sitting behind its own hold) must be cancelled and the hold freed now —
  // the collect message otherwise waits on the lock, and the greeting would
  // surface as the first thing after a resume. The 'end' phase only drops the
  // mark: a forced rotation during the collect is refused above by the mark,
  // and nothing owns a hold to release by then.
  manager.on('side:collect', ({ agent, phase }) => {
    if (!agent) return;
    if (phase === 'end') { collecting.delete(agent); return; }
    collecting.add(agent);
    release(agent, held.get(agent), '副窗被收起');
  });
}

module.exports = { createSideRotateGreeting };
