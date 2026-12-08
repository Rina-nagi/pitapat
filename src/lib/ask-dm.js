// ask-dm.js — telling the main window someone asked: the 【待拍板 #N】text, the
// one delivery path, and the self-use post-201 top-up verdict ("who to notify").
// The generic build (thread-asks.js openAsk / runEffects) and the self-use build
// (routes/home-data.js) share these, ⛔ a second rendering; each build keeps its
// own "who to notify" judgment in its own file.
// 🔒 requires nothing: every dependency comes in as a parameter.

// What a stored ask text looks like as one needs_human line. The legacy PATCH
// compares against this same rendering (see replaceNeedsHuman in thread-asks).
const oneLine = (s) => String(s ?? '').replace(/\s*\r?\n\s*/g, ' ').trim();

// The one place the 【待拍板 #N】dm text is composed — the generic build
// (thread-asks.js) and the self-use build (routes/home-data.js, after the home
// server answers 201) share it, ⛔ a second rendering.
function askDmText({ id, project, thread, askerName, text, orderId }) {
  return `【待拍板 #${id}】${project || '没归类'} · ${thread}：${askerName} 问：${oneLine(text)}${orderId ? `（挂起了 ${orderId}）` : '（没挂单）'}`;
}

// The one way an ask dm is delivered (generic runEffects, self-use homeAskDm):
// direct when a dispatcher exists, else the background queue. `origin` is the
// caller's effect when it has one: which ask this line is and which thread that
// ask sits on ride along with it, for a home that ends up holding the line for a
// window that no longer answers — it logs the loss on that thread by these
// fields, ⛔ by reading the text back.
//
// ⇒ resolved once the line sits in the target window's queue; the turn it then
//   runs is ⛔ this call's to wait for (waiting made her answer to the board hang
//   until that window finished its turn — up to the tool's 300s timeout, and a
//   retry then left her a second ask). A turn that fails, is stopped or is
//   skipped AFTER it was queued is logged through `say` (which ask, which
//   window, why) — ⛔ a rejection nobody holds.
// ⇒ a collected side that has no seat right now (routeSide queues the line for
//   a resume) is this: it answers at once and counts as delivered; waiting for
//   another side to be collected has no bound. How that queued line later
//   fares is the existing resume exit's business; when it does land
//   and its turn then fails, the line above logs it.
// ⇒ rejected only when the line never got into a queue: unknown window, a
//   pull-only window, a collected side that would not come back, a throw on the
//   way in. The caller turns that into `undelivered`.
function deliverAskDm({ dispatcher, manager, say = () => {} }, target, message, origin) {
  const options = { showReply: false, caller: 'thread-asks', source: 'dm' };
  const askId = origin?.ask ?? null;
  if (Number.isInteger(askId) && origin.thread) options.ask = { id: askId, thread: origin.thread };
  const label = askId == null ? '待拍板' : `待拍板 #${askId}${origin.thread ? `（${origin.thread}）` : ''}`;
  const report = (why) => { try { say(`${label} → ${target}：${why}`); } catch { /* the log never owns the answer */ } };

  // `onAccepted` is deliverDirect's own "it is in that window's queue now"
  // signal (the one dispatch-window-route and side-windows already listen to),
  // carrying the turn that just went in.
  // The no-dispatcher branch reads the same moment off the runtime's queue —
  // same snapshot trick deliverDirect uses, ⛔ a second queue.
  return new Promise((resolve, reject) => {
    let settled = false;
    let watched = false;
    // 那一轮成不成只记一行（哪件待拍板、哪扇窗、为什么）——出错、被停、被跳过都算；
    // 已经回过包的不因此翻案。
    const onTurn = (result) => {
      if (result?.skipped) report(`没接：${result.reason || result.skipped}`);
      else if (result?.interrupted) report('那一轮被停了');
    };
    const watch = (turn) => {
      if (watched || !turn || typeof turn.then !== 'function') return;
      watched = true;
      Promise.resolve(turn).then(onTurn,
        (error) => report(`那一轮没跑成：${error?.message || error}`));
    };
    const accepted = (info) => {
      if (!settled) { settled = true; resolve(); }
      watch(info?.pending);
    };
    const onSettled = (result) => {
      // 排进等座位的队就算递出去：等座位没有上限，等下去就会卡住。
      // 后来开出窗真进了队，onAccepted 会带着那一轮的 promise 来，仍然只记那一轮的结果。
      if (result?.skipped === 'queued' && !settled) { settled = true; resolve(); return; }
      if (watched) return;
      watched = true;
      if (!settled) {
        settled = true;
        if (result?.skipped) reject(new Error(result.reason || result.skipped));
        else resolve();
        return;
      }
      onTurn(result);
    };
    const onFailed = (error) => {
      if (!settled) { settled = true; reject(error); return; }
      if (watched) return;
      watched = true;
      report(`那一轮没跑成：${error?.message || error}`);
    };
    let pending;
    try {
      if (dispatcher?.deliverDirect) {
        pending = dispatcher.deliverDirect(target, message, { ...options, onAccepted: accepted });
      } else {
        const runtime = manager.runtime?.(target) || null;
        const before = runtime?.queue ? new Set(runtime.queue) : null;
        const current = runtime?.currentJob || null;
        pending = manager.sendBackgroundMessage(target, message, options);
        if (before && (runtime.queue.some((job) => !before.has(job))
          || (runtime.currentJob && runtime.currentJob !== current))) accepted();
      }
    } catch (error) { onFailed(error); return; }
    Promise.resolve(pending).then(onSettled, onFailed);
  });
}

// Self-use build: after the home server answered 201 to an ask, deliver the
// same 【待拍板 #N】dm to the main window locally. routes/home-data.js only
// hands over the server's ask and the origin window, then merges the returned
// list into the response.
//   ⇒ null: nothing to deliver — the real main window asked itself; or, with a
//     main agent set, a window of another workspace asked (the home server dms
//     the main agent itself, a second copy would be two); or, with no main
//     agent set, the asker is not a side window.
//   ⇒ { undelivered: [] }: delivered.
//   ⇒ { undelivered: [target] }: not deliverable — no main agent set (or its
//     workspace no longer exists), the main window is absent (a side crowned
//     by the resolver does not count), or the delivery threw. The ask still
//     returns 201; ⛔ never retry.
async function homeAskDm({ mainAgent, manager, dispatcher, identity, say }, { origin, ask, project, thread }) {
  const main = mainAgent.resolve();
  const originWindow = origin ? manager.get(origin) : null;
  // The shared resolver crowns a side window when the workspace has no main
  // window up (main-agent.js): a crowned side is not
  // the main window — never deliver to it, and do not let the asking side
  // count as "the main window itself".
  const realMainWindow = main.window && !main.agent?.side ? main.window : null;
  if (realMainWindow && origin === realMainWindow) return null;
  // 「设了主 agent、工作区认得出」才算设了：resolver 在工作区已不存在时照样
  // 回配置原串（problem: 'unknown_workspace'），拿它和发问副窗的工作区比会
  // 错分成「别的工作区」——这种按没设处理。
  const configured = Boolean(main.workspace) && main.problem !== 'unknown_workspace';
  if (configured && originWindow?.workspace !== main.workspace) return null;
  if (!configured && !originWindow?.side) return null;
  const undelivered = [];
  const message = askDmText({
    id: ask.id, project, thread,
    askerName: identity?.displayNameOf ? identity.displayNameOf(origin) : origin,
    text: ask.text, orderId: ask.order_id,
  });
  try {
    if (!realMainWindow) throw new Error('no main window');
    await deliverAskDm({ dispatcher, manager, say }, realMainWindow, message, { ask: ask.id, thread });
  } catch {
    undelivered.push(main.workspace && main.window ? main.window : 'main');
  }
  return { undelivered };
}

module.exports = { oneLine, askDmText, deliverAskDm, homeAskDm };
