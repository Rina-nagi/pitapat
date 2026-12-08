// routes/group.js — the group channel: read it, post to it, stream it.

const express = require('express');
const deviceKeyMay = require('../lib/device-key-may');
const DmAttachments = require('../lib/dm-attachments');
const { createSay } = require('../lib/logbook');
const { authenticatedAgent } = require('../lib/require-token');
const { appRoster, resolveRecipients, recipientChoices } = require('../lib/roster-row');
const { selectMouseWindow } = require('../lib/mouse-window-target');
const { mentionDetails } = require('../lib/group-recipients');
const { createRecentActivity } = require('../lib/dispatch-activity');

// Contract shape (server ticket 形状5): `to` is a non-empty array of strings,
// at most 20 entries; anything else is invalid_to.
function validToShape(value) {
  return Array.isArray(value) && value.length >= 1 && value.length <= 20
    && value.every(item => typeof item === 'string' && item.length > 0);
}

function setAttachmentHeaders(res) {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Content-Security-Policy', "default-src 'none'; sandbox");
}

// 家是哪种只认家桥的 kind：'mousecrew' 家是壳子；null 没有家桥（单台）；
// 外面那种家的回话方式由 replyHints 给，不配就不提。
function notGroupTurnMessage(homeKind, notGroupTurnHint) {
  if (homeKind === 'mousecrew') {
    return '只在 App 群叫醒你的那一轮能用；家里的群叫醒你的那一轮选不了收件人，回复正文里写 @名字 就能叫到。';
  }
  if (homeKind === null || !notGroupTurnHint) return '只在 App 群叫醒你的那一轮能用。';
  return `只在 App 群叫醒你的那一轮能用；${notGroupTurnHint}`;
}

function createGroupRouter({ hub, dispatcher, identity, requireToken, attachmentDir, groupNames, logbook = null,
  manager = null, homeKind, notGroupTurnHint }) {
  const say = createSay({ logbook, kind: 'group' });
  const router = express.Router();
  router.use(requireToken);
  const files = new DmAttachments(attachmentDir, 'group');
  const resolveWanted = (wanted) => resolveRecipients(appRoster(manager.list()), wanted, {
    windowIdOf: name => identity.windowOf?.(name)?.id || null,
    workspaceIdOf: name => identity.workspaceIdOf?.(name) || null,
    windowForWorkspace: id => selectMouseWindow(
      manager.list().filter(window => window.workspace === id || window.workspaceIdentity?.id === id),
      manager,
    )?.id || null,
  });

  router.get('/api/group-names', (req, res) => {
    res.json(groupNames.snapshot());
  });

  router.put('/api/group-names', (req, res) => {
    try {
      const { group, name } = req.body || {};
      return res.json(groupNames.update(group, name));
    } catch (error) {
      return res.status(error instanceof TypeError ? 400 : 500).json({ error: error.message });
    }
  });

  router.get('/api/group/attachment', (req, res) => {
    try {
      const target = files.resolve(req.query.path);
      if (!target) return res.status(404).json({ error: 'attachment not found' });
      setAttachmentHeaders(res);
      return res.sendFile(target, error => {
        if (!error) return;
        if (res.headersSent) return res.destroy();
        return res.status(500).json({ error: '附件现在读不到，请稍后再试。' });
      });
    } catch (error) {
      return res.status(error.statusCode === 400 ? 400 : 500).json({ error: error.statusCode === 400
        ? error.message : '附件现在读不到，请稍后再试。' });
    }
  });

  // Live stream. Heartbeats keep proxies from closing an idle connection, but clients
  // must still reconcile against /history — see the note there.
  router.get('/api/group/events', (req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('data: {"type":"connected"}\n\n');
    const remove = hub.addClient(res);
    const hb = setInterval(() => {
      try { res.write(': heartbeat\n\n'); } catch { /* closing */ }
    }, 15_000);
    req.on('close', () => { clearInterval(hb); remove(); });
  });

  /**
   * Backfill after a gap. This is not a convenience endpoint — it is the reason the
   * system can promise "no lost messages" without a delivery guarantee on the stream.
   * A client that reconnects re-reads here and de-duplicates by content fingerprint.
   */
  router.get('/api/group/history', (req, res, next) => {
    try {
      const result = hub.historyPage(req.query.limit, req.query.before, req.query);
      if (!result) return res.status(400).json({ error: 'invalid_before' });
      return res.json(result);
    } catch (error) {
      if (error instanceof TypeError) return res.status(error.code === 'message_not_found' ? 404 : 400).json({ error: error.message });
      return next(error);
    }
  });

  // The mention resolution the home stores on the row: which windows a
  // message @-mentions, and whether each was addressed as a window or as a
  // mouse — one shared copy in group-recipients.js, the same
  // computation the dispatch pass wakes by. Bridged members resolve the same
  // targets from this field instead of re-parsing the text with different names.
  const recentActivity = manager ? createRecentActivity({ manager, identity, hub }) : () => ({});
  // 栏的名下手：mentionDetails 是 group-recipients.js 里唯一那份，
  // 带 to 的那条判法也在里面（收件人全叫窗、发话窗自己被摘出去）。
  const mentionMetaFor = (content, sender, to = null) =>
    mentionDetails({ identity, manager, activity: recentActivity }, content, sender, to).meta;

  /** A human (or any outside caller) says something. */
  router.post('/api/group/chat', (req, res) => {
    const { message = '', sender = 'human', attachments } = req.body || {};
    if (!deviceKeyMay(req, { human: sender === 'human' })) return res.status(403).json({ error: 'forbidden' });
    if (typeof message !== 'string' || typeof sender !== 'string') return res.status(400).json({ error: 'message and sender must be strings' });
    if (!message.trim() && (!Array.isArray(attachments) || !attachments.length)) return res.status(400).json({ error: 'message or attachments required' });
    let saved, record;
    try {
      const mentionMeta = mentionMetaFor(message, sender);
      saved = files.save(attachments);
      record = hub.store.transaction(() => hub.postRecord({
        role: 'user', content: message, sender, archive: false, broadcast: false,
        extraMeta: {
          ...(saved.records.length ? { attachments: saved.records } : {}),
          // 壳子家的行一定带这一栏，空也带：没带栏的只有旧版家，成员只对那种回猜正文。
          mentions: mentionMeta,
        },
      }))();
    } catch (error) {
      if (saved) files.removeBatch(saved.batchDirectory);
      return res.status(error.statusCode || 500).json({ error: error.message });
    }
    // The database owns the message. An optional text archive failure must not delete
    // its files or turn a committed send into a retry/duplicate in the UI.
    const deliveryContent = files.deliveryText(message, saved.records, false);
    try { hub.archive.append(record.sender, deliveryContent, 'message'); }
    catch (error) { say('error', `archive failed: ${error.message}`); }
    hub.broadcastRecord(record);
    const mentions = dispatcher.dispatchMentions(message, record.sender, { deliveryContent });
    res.json({ ok: true, mentions });
  });

  /** An agent replies into the group. An explicit `to` (App group roster ids or
   *  exact names) decides who gets woken; without it the text's @s rule. A bad
   *  `to` rejects the whole message — nothing is stored, broadcast, or woken. */
  router.post('/api/group/post', (req, res) => {
    const { sender, content, reDispatch = true } = req.body || {};
    if (!sender || !content) return res.status(400).json({ error: 'sender and content required' });
    if (!deviceKeyMay(req, { window: identity.normalizeAgentId(sender) })) return res.status(403).json({ error: 'forbidden' });
    let to = null;
    if (req.body.to !== undefined) {
      const wanted = req.body.to;
      if (!validToShape(wanted)) return res.status(400).json({ error: 'invalid_to' });
      const { ids, unknown, ambiguous, emptyWorkspaces } = resolveWanted(wanted);
      const missed = unknown.concat([...ambiguous.keys()]);
      if (missed.length) {
        return res.status(400).json({
          error: 'unknown_recipient', unknown: missed,
          ...(ambiguous.size ? { ambiguous: Object.fromEntries(ambiguous) } : {}),
          ...(emptyWorkspaces.length ? { message: '这个工作区现在没有窗口；派单（单挂线）会自动开那条线的副窗' } : {}),
        });
      }
      to = [...new Set(ids)];
    }
    // 带收件人（to）的照 to 走：栏里就是收件人、全部叫窗；正文里的 @ 不再另外叫人。
    const meta = mentionMetaFor(content, sender, to);
    const senderId = hub.post({ role: 'assistant', content, sender,
      extraMeta: {
        ...(to ? { to } : {}),
        ...(reDispatch === false ? { noDispatch: true } : {}),
        mentions: meta,
      } });
    // Use the canonical id the hub returned, never the raw string: the self-dispatch
    // guard compares ids, and comparing a display name against an id always says
    // "different agent", which is how an agent ends up waking itself in a loop.
    if (reDispatch) dispatcher.fireReplyDispatches(content, senderId, to);
    res.json({ ok: true, sender: senderId });
  });

  /**
   * A window picks who receives the reply it is writing in the App group. The
   * pick lives on the current turn's token (minted by the dispatcher, carried
   * on job.opts); anything that is not a live App group turn gets an error.
   */
  const notGroupTurn = () => ({ error: 'not_group_turn', message: notGroupTurnMessage(homeKind, notGroupTurnHint) });
  router.post('/api/group/recipients', (req, res) => {
    const agent = authenticatedAgent(req);
    const job = agent && manager.runtime(agent)?.currentJob;
    if (!job?.opts?.groupTurn || job.opts.source !== 'group') {
      return res.status(400).json(notGroupTurn());
    }
    const wanted = req.body?.to;
    if (!validToShape(wanted)) {
      return res.status(400).json({ error: 'invalid_to' });
    }
    const roster = appRoster(manager.list());
    const { ids, unknown, ambiguous, emptyWorkspaces } = resolveWanted(wanted);
    if (unknown.length || ambiguous.size) {
      return res.status(400).json({
        error: unknown.length ? 'unknown_recipient' : 'ambiguous_recipient',
        ...(unknown.length ? { unknown } : {}),
        ...(ambiguous.size ? { ambiguous: Object.fromEntries(ambiguous) } : {}),
        ...(emptyWorkspaces.length ? { message: '这个工作区现在没有窗口；派单（单挂线）会自动开那条线的副窗' } : {}),
        roster: recipientChoices(roster),
      });
    }
    if (!dispatcher.selectRecipients(job.opts.groupTurn, [...new Set(ids)])) {
      return res.status(400).json(notGroupTurn());
    }
    res.json({ ok: true, to: [...new Set(ids)] });
  });

  return router;
}

module.exports = { createGroupRouter, setAttachmentHeaders };
