'use strict';

const HomeConnection = require('./HomeConnection');
const MovedHistory = require('./MovedConversationHistory');
const MessagePairIndex = require('./MessagePairIndex');
const { createPairIndex } = require('./home-dm-matches');
const { encoded, decoded, validSourceCursor, decode, cursor } = require('./home-dm-history-cursor');
const { historyOptions } = require('./message-history');
const { localRead } = require('./home-dm-history-rows');
const { createHomeDmHistoryReader } = require('./home-dm-history-reader');
const historyOrder = require('./history-order');
const { createHomeDmSources } = require('./home-dm-history-sources');
const { createHomeDmHistoryAnchor } = require('./home-dm-history-anchor');

function createHomeDmHistory({ db, manager, homeBridge, historyPager, mayRead, say }) {
  const sources = createHomeDmSources({ db, manager, homeBridge, historyPager, say });
  const reader = createHomeDmHistoryReader({ sources });
  const anchors = createHomeDmHistoryAnchor({ db, manager, homeBridge, historyPager });
  const pairs = createPairIndex(db);

  function annotate(result, window) {
    if (!result || !window?.bridged) return result;
    const sourceIds = MovedHistory.sourceIds(db, window.bridgedDevice, result.messages.map(row => row.id));
    const generations = pairs.generations(result.messages.map(row => row.id));
    return { ...result, messages: result.messages.map(row => ({ ...row, sourceId: sourceIds.get(row.id) ?? null,
      pairGeneration: generations.get(row.id) ?? null })) };
  }

  function directPage(req, channel, sessionId) {
    const direction = historyOrder(req.query.after !== undefined);
    const source = decoded(req.query[direction.field]), window = manager.get(req.params.id);
    if (source?.v !== 4) return annotate(historyPager.page(
      { channel, sessionId, ...historyOptions(req.query) }), window);
    if (!window?.bridged || sessionId || !HomeConnection.validHistoryBefore(req.query[direction.field])
      || Object.keys(req.query).some(key => ![direction.field, 'limit'].includes(key))
      || source.r !== undefined && source.r !== direction.field
      || direction.forward && source.r !== 'after'
      || !validSourceCursor(source, channel, window.bridgedDevice)) return null;
    const options = { device: source.d, windowId: source.w, channel, before: source.b,
      limit: Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), direction.forward ? 100 : 200),
      after: source.x, native: source.n, forward: direction.forward, match: { sql: '1', params: [] } };
    const result = source.q === 'native' ? MovedHistory.nativePage(db, options) : MovedHistory.sourcePage(db, options);
    if (!result) return null;
    const edge = result[direction.more];
    const point = edge === null || source.q !== 'native' ? edge : { id: edge.id, ts: edge.ts };
    const next = edge === null ? null : source.q === 'native' && source.r === undefined
      ? historyPager.cursorFor(edge, channel) : encoded({ ...source, b: point });
    if (!HomeConnection.validHistoryBefore(next)) throw new Error('source_cursor_too_large');
    return annotate({ messages: result.messages, [direction.more]: next }, window);
  }

  function unavailable(res, id, channel, limit) {
    const local = localRead(() => historyPager.page({ channel, limit }));
    const messages = local.messages.map(row => ({ ...row, id: `unavailable:local:${row.id}` }));
    messages.push({ id: `unavailable:notice:${id}`, role: 'system',
      content: '家现在连不上，别处发给它的私聊暂时看不到。家连通后刷新会恢复。',
      ts: new Date().toISOString(), metadata: JSON.stringify({ sender: 'system' }) });
    return res.json({ messages, older: cursor(false, local.messages[0], channel, null, null, 'before', null, null) });
  }

  async function centered(id, target, channel, raw, limit) {
    const value = await anchors.resolve(id, target, channel, raw);
    const leftStart = reader.seed(id, target, channel, value.entry, value.progress, false);
    const rightStart = reader.seed(id, target, channel, value.entry, value.progress, true);
    const [left, right] = await Promise.all([
      reader.page(id, target, channel, leftStart, limit, false), reader.page(id, target, channel, rightStart, limit, true),
    ]);
    return { messages: [...left.messages, ...reader.project(id, target, channel, [value.entry]), ...right.messages],
      older: left.continuation, newer: right.continuation, target: value.target };
  }

  function failure(error, res, id, channel, limit, paging, mode) {
    if (error.code === 'message_not_found') return res.status(404).json({ error: 'message_not_found' });
    if (mode !== 'before' && (error.code === 'around_unsupported' || error.code === 'unsupported_endpoint'
      || error.statusCode === 409)) return res.status(409).json({ error: 'around_unsupported' });
    if (['invalid_before', 'invalid_after'].includes(error.code))
      return res.status(400).json({ error: mode === 'after' ? 'invalid_after' : error.code });
    if (error.code === 'local_history_unavailable') return res.status(500).json({ error: 'local_history_unavailable' });
    if (paging && (error.code === 'unsupported_endpoint' || error.statusCode === 400
      && ['invalid_before', 'invalid_after'].includes(error.upstreamError)))
      return res.status(400).json({ error: mode === 'after' ? 'invalid_after' : 'invalid_before' });
    say('warn', `家里私聊暂时读不到：${error.code || 'invalid_response'}`, { agent: id });
    if (paging) return res.status(502).json({ error: 'home_history_unavailable' });
    try { return unavailable(res, id, channel, limit); }
    catch { return res.status(500).json({ error: 'local_history_unavailable' }); }
  }

  return async (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!mayRead(req)) return res.status(403).json({ error: 'forbidden' });
    const id = req.params.id, channel = `dm-${id}`, target = manager.get(id)?.homeIdentity?.id;
    const sessionId = req.query.localSessionId ? String(req.query.localSessionId) : null;
    try { historyOptions(req.query); }
    catch (error) { return res.status(400).json({ error: error.code }); }
    if (homeBridge?.config?.kind !== 'mousecrew' || !target || sessionId) {
      try {
        const result = directPage(req, channel, sessionId);
        if (manager.get(id)?.bridged) res.set(MessagePairIndex.HEADER, String(pairs.watermark()));
        return result ? res.json(result) : res.status(400).json({ error: req.query.after !== undefined ? 'invalid_after' : 'invalid_before' });
      } catch (error) {
        if (error instanceof TypeError) return res.status(error.code === 'message_not_found' ? 404 : 400).json({ error: error.message });
        return next(error);
      }
    }
    const mode = req.query.around !== undefined ? 'around' : req.query.after !== undefined ? 'after' : 'before';
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || (mode === 'before' ? 50 : 25), 1), mode === 'before' ? 200 : 100);
    const paging = req.query[mode] !== undefined && req.query[mode] !== null;
    try {
      if (mode === 'around') return res.json(await centered(id, target, channel, req.query.around, limit));
      const before = paging ? decode(req.query[mode], channel, HomeConnection.validHistoryBefore, target, null) : null;
      if (paging && !before || mode === 'after' && before?.v !== 5
        || before?.v === 5 && before.r !== mode || before?.v === 3 && before.l.id > 0
        && !localRead(() => MovedHistory.hasAnchor(db, channel, before.l)))
        return res.status(400).json({ error: `invalid_${mode}` });
      if (before?.h === false) return res.status(503).json({ error: 'home_history_unavailable' });
      if (mode === 'after') await anchors.validate(channel, target, before, 'invalid_after');
      const result = await reader.page(id, target, channel, before, limit, mode === 'after');
      return res.json({ messages: result.messages, [mode === 'after' ? 'newer' : 'older']: result.continuation });
    } catch (error) { return failure(error, res, id, channel, limit, paging, mode); }
  };
}

module.exports = { createHomeDmHistory };
