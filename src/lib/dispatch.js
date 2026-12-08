// dispatch.js — turn "@someone, do X" into exactly one delivery.
//
// Two invariants worth defending in review:
//
// 1. One agent, one route. A crew member is local, remote, or terminal — never two at
//    once. Double-delivery means the same instruction arrives twice and the agent answers
//    twice, and the second answer usually contradicts the first.
//
// 2. Re-dispatch stops after one hop. An agent's reply may @ someone else, and that
//    someone gets woken — but their reply does not chain further. There is deliberately
//    no cooldown timer instead: a previous version suppressed "second @mention within
//    120s", which silently swallowed *different* messages in a busy discussion. Sender
//    thought it landed; it never arrived. Deliver twice before dropping once.

const bus = require('./event-bus');
const { createSay } = require('./logbook');
const { createRecentActivity } = require('./dispatch-activity');
const { randomUUID } = require('crypto');
const { deliverToTargets, mentionDetails } = require('./group-recipients');
const { withOpening } = require('./resume-round');
const { createTurnRecipients } = require('./turn-recipients');
const GroupInterjection = require('./group-interjection');
const { isSilentGroupReply } = require('./group-reply');
const { createDispatchWindowRoute } = require('./dispatch-window-route');
const { createEmptyWorkspaceNotices } = require('./workspace-empty-notices');

function createDispatcher({ manager, identity, hub, workspace, config, logbook = null,
  sideRouter = () => null, homeGroupSettings = null }) {
  const say = createSay({ logbook, kind: 'dispatch' });
  // This dispatcher's per-turn recipient picks. The group route reaches it
  // through selectRecipients — the table never becomes process-global state.
  const turnRecipients = createTurnRecipients();
  // The side router is assembled later (agents router owns sides); it plugs in
  // via setSideRouter. Until then every call sees no router — current behavior.
  let getRouter = sideRouter;
  const setSideRouter = (router) => { getRouter = () => router; };
  // What a window registered over the bridge gets instead of a push lives in the
  // "outer lines" block, which this one may not require. The router owns both, so
  // it plugs the store in here — same late binding as the side router.
  let backgroundDm = null;
  const setBackgroundDm = (store) => { backgroundDm = store; };
  const windowRoute = createDispatchWindowRoute({
    manager, identity, config, getRouter: () => getRouter(), say, hub,
  });
  const reconnectWaitMs = (config.remoteBridge && config.remoteBridge.reconnectWaitMs) || 60_000;
  const postEmptyWorkspaceNotices = createEmptyWorkspaceNotices({ manager, identity, config, hub });
  const recentActivity = createRecentActivity({ manager, identity, hub });
  const groupInterjection = homeGroupSettings ? new GroupInterjection({
    manager, settings: homeGroupSettings, say, followup: dispatchFollowup,
  }) : null;

  // Terminal agents are not pushed to from here. They pull: their sidecar subscribes to
  // the group stream and injects into the window. All this side has to do is make sure
  // the message exists in the group — which post() already did.
  function isPulled(cfg) { return cfg.transport === 'terminal'; }

  /**
   * Has this instruction gone stale while it waited? Same fail-open contract as the local
   * queue: only an explicit "skip" drops it, and anything unexpected delivers.
   */
  function isStale(freshness, id) {
    if (typeof freshness !== 'function') return false;
    let verdict;
    try { verdict = freshness(); }
    catch (e) {
      say('error', `freshness check threw, delivering anyway: ${e.message}`, { agent: id });
      return false;
    }
    if (verdict && verdict.skip) {
      say('info', `dropping stale message: ${verdict.reason || 'stale'}`, { agent: id });
      return true;
    }
    return false;
  }

  async function dispatchRemote(id, cfg, text, senderDisplay, reDispatch) {
    const formatted = `[group] ${senderDisplay}: ${text}`;
    let result;
    try {
      result = await deliverRemote(id, cfg, formatted, 'group', true);
    } catch (e) {
      // Surface it in the group. A transport failure that only reaches the log looks
      // exactly like an agent choosing not to answer.
      const notice = `(${cfg.displayName} link did not respond: ${e.message})`;
      // 错误行也带空叫谁栏：家自己一个都没叫，不带成员会按正文认 @。
      hub.post({ role: 'assistant', content: notice, sender: id, error: true,
        extraMeta: { mentions: [] } });
      return notice;
    }
    const reply = (result && result.text) || `(${cfg.displayName} returned nothing)`;
    // A turn woken by a reply may not wake anyone with its own reply. The
    // noDispatch marker makes the one-hop rule visible to bridges and history.
    postReply(id, reply, { redispatch: reDispatch });
    return reply;
  }

  async function deliverRemote(id, cfg, text, source, notifyGroupWaiting, freshness, onStart) {
    if (isStale(freshness, id)) return { text: '', skipped: 'stale' };
    let remote = manager.remotes.get(id);
    if (!(remote && remote.online && remote.sendFn)) {
      if (notifyGroupWaiting) hub.broadcast({ type: 'waiting', sender: id });
      await manager.waitForRemote(id, reconnectWaitMs);
      if (isStale(freshness, id)) return { text: '', skipped: 'stale' };
      remote = manager.remotes.get(id);
    }
    if (!(remote && remote.online && remote.sendFn)) {
      throw new Error(`${id} did not reconnect within ${Math.round(reconnectWaitMs / 1000)}s`);
    }
    if (typeof onStart === 'function') onStart();
    const result = await remote.sendFn(text, { source });
    return result || { text: '' };
  }

  async function deliverLocal(id, text, source, freshness, onStart, caller, groupTurn = null) {
    const options = { source, freshness };
    if (typeof onStart === 'function') options.onStart = onStart;
    if (caller) options.caller = caller;
    if (groupTurn) options.groupTurn = groupTurn;
    const result = await manager.runtime(id).send(text, options);
    return result || { text: '' };
  }

  // 记单：带着「有活」标记递进来的单（order-hold sendNotice/wake 打的标），
  // 主窗副窗都记到当前会话的 orderIds 上——单号不写成会话标题。
  function orderRecorder(id, orderRef) {
    return orderRef?.id && orderRef.record === true
      ? () => manager.recordOrder?.(id, orderRef.id) : null;
  }

  /** Deliver through the existing window queue without publishing into the default group. */
  async function deliverTo(id, text, { source, freshness, onStart, caller }) {
    const cfg = manager.get(id);
    if (!cfg) throw new Error(`unknown agent "${id}"`);
    if (cfg.transport === 'terminal') throw new Error(`terminal window "${id}" cannot receive pushed messages`);
    if (cfg.transport === 'remote') return deliverRemote(id, cfg, text, source, false, freshness, onStart);
    return deliverLocal(id, text, source, freshness, onStart, caller);
  }

  async function deliverDirect(id, text, options = {}) {
    const cfg = manager.get(id);
    if (!cfg) throw new Error(`unknown agent "${id}"`);
    // A window registered over the bridge lives on another device and pulls what
    // waits for it — there is no runtime here to push into. Judged before the
    // collected-side resume below: that resume is this device's move, and the
    // member resumes its own collected sides when it pulls this.
    if (cfg.bridged === true) {
      if (!backgroundDm) throw new Error(`bridged window "${id}" has no background queue`);
      return backgroundDm(id, text, options);
    }
    const { onAccepted, reportFailure, ...messageOptions } = options;
    const send = (dest, _failure, prefix, unheld = false) => {
      const runtime = typeof onAccepted === 'function' ? manager.runtime(dest) : null;
      const queuedBefore = runtime?.queue ? new Set(runtime.queue) : null;
      const currentBefore = runtime?.currentJob || null;
      const pending = manager.sendBackgroundMessage(dest, withOpening(prefix, text), messageOptions);
      if (queuedBefore) {
        const queued = runtime.queue.some(job => !queuedBefore.has(job));
        const started = runtime.currentJob && runtime.currentJob !== currentBefore;
        // 这一轮跟着进队的信号一起交出去：发话那处要看它成没成，才接得住。
        if (queued || started) onAccepted({ id: dest, localSessionId: null, pending });
        // 排队层替这里发的那一下，返回的那一轮没人接：当场没进队也没开始（接回后一起来就失败），
        // 就只剩 reportFailure 能把「没送进任何窗口」带回发话那处。
        else if (unheld && typeof reportFailure === 'function') {
          void Promise.resolve(pending).catch(() => {});
          reportFailure({ type: 'fail', step: 'resume', code: 'not_accepted', destination: dest });
        }
      }
      return pending;
    };
    if (cfg.side?.collected === true) {
      const router = getRouter();
      if (!router) throw new Error(`collected side window "${id}" cannot be resumed`);
      const route = await router.routeSide(cfg.side.parent, id,
        (dest, failure, prefix) => send(dest, failure, prefix, true), { reportFailure });
      if (route?.queued) return { skipped: 'queued' };
      if (!route?.id) throw new Error(`side window "${id}" could not be resumed`);
      return send(route.id, null, route.opening);
    }
    return send(id);
  }

  function dispatchFollowup(id, message, reDispatch) {
    const cfg = manager.get(id);
    if (!cfg || cfg.transport !== 'local') return Promise.resolve('');
    return dispatchLocal(id, cfg, message, 'system', reDispatch, null, 'group:app-followup', {}, 'system', {
      followup: true, quietEmpty: true,
    });
  }

  async function dispatchLocal(id, cfg, text, senderDisplay, reDispatch, freshness, caller, orderRef,
    senderId = null, internal = {}) {
    const formatted = `[group] ${senderDisplay}: ${text}`;
    const recordOrder = orderRecorder(id, orderRef);
    const shouldRedispatch = () => (
      typeof reDispatch === 'function' ? reDispatch() : reDispatch
    );
    let started = false;
    const markStarted = (localSessionId = null, turnId = null) => {
      if (started) return;
      started = true;
      recordOrder?.();
      manager.emit('delivery', {
        agent: id, delivery: 'group',
        from: senderDisplay, excerpt: String(text).slice(0, 80),
        ...(localSessionId ? { localSessionId } : {}), ...(turnId ? { turnId } : {}),
      });
    };
    // One token per turn: a queued next turn mints its own, so recipient picks
    // cannot overwrite this turn or leak into the next reply.
    const groupTurn = randomUUID();
    const tracked = groupInterjection && !internal.followup && senderId
      ? groupInterjection.track({
        windowId: id, sender: senderId, message: formatted, freshness, groupTurn, reDispatch,
        immediateInterjection: internal.immediateInterjection, onDelivered: markStarted,
      })
      : null;
    turnRecipients.open(groupTurn);
    let result;
    try {
      const pending = deliverLocal(id, withOpening(internal.prefix, formatted), 'group',
        tracked ? () => groupInterjection.freshness(tracked) : freshness,
        (localSessionId, turnId) => {
          if (tracked) groupInterjection.started(tracked);
          markStarted(localSessionId, turnId);
        }, caller || 'group', groupTurn);
      if (tracked) groupInterjection.queued(tracked);
      result = await pending;
    } catch (error) {
      turnRecipients.clear(groupTurn);
      throw error;
    } finally {
      if (tracked) groupInterjection.finish(tracked);
    }

    // Any skipped verdict ends here: no fake "returned nothing" post and no re-dispatch.
    if (result && result.skipped) { turnRecipients.clear(groupTurn); return ''; }
    const replyText = String(result?.text || '').trim();
    if (internal.quietEmpty && (!replyText || isSilentGroupReply(replyText))) {
      turnRecipients.clear(groupTurn);
      return '';
    }

    // Interrupted turns post their partial text without carrying a recipient pick forward.
    if (result && result.partial) {
      turnRecipients.clear(groupTurn);
      postReply(id, result.text, { redispatch: shouldRedispatch() });
      return result.text;
    }

    const to = turnRecipients.take(groupTurn);
    const reply = result.text || `(${cfg.displayName} returned nothing)`;
    postReply(id, reply, { to, redispatch: shouldRedispatch() });
    return reply;
  }

  /**
   * Deliver one message to one agent.
   * @param {object} opts { reDispatch = true, freshness }
   */
  async function dispatchTo(id, text, senderDisplay, opts = {}) {
    const { reDispatch = true, freshness, caller, immediateInterjection, deliveryContent = text } = opts;
    const recipient = identity.recipientIdOf(id, manager, null, null);
    if (recipient === null) {
      if (opts.orderRef?.id && identity.workspaceIdOf(id)) return '';
      throw new Error(`unknown agent "${id}"`);
    }
    id = recipient;
    const cfg = manager.get(id);
    if (!cfg) {
      const routed = await windowRoute.routeWorkspace(id, text, senderDisplay,
        { ...opts, reDispatch, freshness, caller, immediateInterjection }, dispatchTo);
      if (routed?.handled) return routed.result;
      const live = identity.resolveWindow(id, manager);
      if (live) return dispatchTo(live.id, text, senderDisplay, opts);
      throw new Error(`unknown agent "${id}"`);
    }

    if (isPulled(cfg)) return '';                   // already in the group; its sidecar takes it

    if (cfg.transport === 'remote') {
      // Remote is a push transport, so the staleness check has to happen here — there is
      // no local queue to do it on the way out. Skipping it would leave exactly one
      // transport delivering instructions that everyone else knows are dead.
      if (isStale(freshness, id)) return '';

      const remote = manager.remotes.get(id);
      if (remote && remote.online && remote.sendFn) {
        return dispatchRemote(id, cfg, deliveryContent, senderDisplay, reDispatch);
      }
      hub.broadcast({ type: 'waiting', sender: id });
      const back = await manager.waitForRemote(id, reconnectWaitMs);
      // Check again after the wait. This is the window that actually produces stale
      // wake-ups: up to a minute passed while the worker was away, which is plenty of
      // time for the order to have been submitted, reviewed, or cancelled.
      if (isStale(freshness, id)) return '';
      if (back && manager.remotes.get(id) && manager.remotes.get(id).sendFn) {
        return dispatchRemote(id, cfg, deliveryContent, senderDisplay, reDispatch);
      }
      throw new Error(`${id} did not reconnect within ${Math.round(reconnectWaitMs / 1000)}s`);
    }

    hub.broadcast({ type: 'typing', sender: id });

    const route = opts.windowRouted ? { id } : await windowRoute.routeWindow(id, cfg, text, senderDisplay,
      { ...opts, reDispatch, freshness, caller, immediateInterjection }, dispatchTo);
    if (route.queued) return '';
    const target = route.id;

    // orderRef 只在收进的这条消息上用；换进分窗去的那一跳带的是
    // recordOrder + recordOrderId（把 orderRef 整只带过去会重新分窗）。
    const orderRef = opts.orderRef
      || (opts.recordOrder === true && opts.recordOrderId
        ? { id: opts.recordOrderId, record: true } : null);
    return dispatchLocal(target, manager.get(target) || cfg, deliveryContent, senderDisplay, reDispatch, freshness, caller,
      orderRef, opts.sender, { immediateInterjection, prefix: route.opening ?? opts.prefix });
  }

  // The reply's mention resolution is the single shared copy in
  // group-recipients.js — same computation the group routes stamp.
  const replyMentionDetails = (reply, fromAgent, to) =>
    mentionDetails({ identity, manager, activity: recentActivity }, reply, fromAgent, to);

  /** A reply stored into the group always carries its mentions field: who this
   *  reply woke, or empty when this hop wakes nobody. */
  function postReply(id, text, { to = null, redispatch }) {
    const resolved = redispatch ? replyMentionDetails(text, id, to) : { targets: [], meta: [] };
    hub.post({ role: 'assistant', content: text, sender: id,
      extraMeta: { ...(to ? { to } : {}), mentions: resolved.meta, ...(redispatch ? {} : { noDispatch: true }) } });
    if (redispatch) fireReplyDispatches(text, id, to, resolved);
  }

  /** Wake everyone @mentioned in a reply — one hop only. An explicit `to`
   *  list names the recipients itself; the text's @s are display only.
   *  `resolved` is the computation the stored row's field was written from. */
  function fireReplyDispatches(reply, fromAgent, to = null, resolved = null) {
    const fromId = identity.normalizeAgentId(fromAgent);
    const fromDisplay = identity.displayNameOf(fromId);
    const explicit = deliverToTargets(to, fromId);
    if (!explicit) postEmptyWorkspaceNotices(reply);
    const details = resolved || replyMentionDetails(reply, fromAgent, to);
    for (const target of details.targets) {
      dispatchTo(target, reply, fromDisplay, { reDispatch: false, sender: fromId,
        mouseTarget: details.meta.find(item => item.id === target)?.mouseTarget === true }).catch((e) => {
        hub.broadcast({
          type: 'message', sender: 'system', displayName: 'system', role: 'system', error: true,
          content: `(re-dispatch to @${identity.displayNameOf(target)} failed: ${e.message})`,
          mentions: [],
        });
      });
    }
  }

  /** Wake everyone @mentioned in an incoming message. Returns the ids it woke.
   *  An explicit `to` list (from a reply that picked recipients) replaces
   *  mention parsing: every recipient is dispatched by window (mouseTarget
   *  false), and no workspace notice is derived from the text. */
  function dispatchMentions(content, sender, opts = {}) {
    const { deliveryContent = content, to = null, ...dispatchOptions } = opts;
    const senderDisplay = identity.displayNameOf(sender) || sender;
    const explicit = deliverToTargets(to, identity.normalizeAgentId(sender));
    if (!explicit) postEmptyWorkspaceNotices(content);
    const details = replyMentionDetails(content, sender, to);
    const targets = details.targets;
    for (const id of targets) {
      const mouseTarget = details.meta.find(item => item.id === id)?.mouseTarget === true;
      dispatchTo(id, content, senderDisplay, { ...dispatchOptions, deliveryContent, mouseTarget, sender }).catch((e) => {
        say('error', e.message, { agent: id });
        hub.post({
          role: 'assistant', content: `(${identity.displayNameOf(id)} could not be reached: ${e.message})`,
          sender: id, error: true, archiveType: 'error', extraMeta: { mentions: [] },
        });
      });
    }
    return targets;
  }

  /** The group route's handle for a window's recipient pick: true when the
   *  token still names a live turn, false when the turn already closed. */
  const selectRecipients = (token, ids) => turnRecipients.select(token, ids);

  // Same reasoning as GroupHub.detach(): a global subscription needs a way off the bus.
  const onDispatchMentions = ({ content, sender, freshness, caller, orderRef, to, immediateInterjection }) => {
    dispatchMentions(content, sender, {
      reDispatch: false, freshness, caller, orderRef, to, immediateInterjection,
    });
  };
  bus.on('group:dispatch_mentions', onDispatchMentions);
  const detach = () => {
    bus.off('group:dispatch_mentions', onDispatchMentions);
    groupInterjection?.destroy();
  };

  return { deliverTo, deliverDirect, dispatchTo, dispatchMentions, fireReplyDispatches, detach, setSideRouter, setBackgroundDm, selectRecipients };
}

module.exports = { createDispatcher };
