import { subscribeSSE } from './sse.js';
import { createRetainedSelection } from './retainedSelection.js';
import { emptyHeld, mergeLatest, prependPage, appendRow, markFailed, markReading, trim } from './pagedHistory.js';

export function createHomeGroupState(client, publish, { stream = subscribeSSE, now = Date.now, schedule = setTimeout, cancel = clearTimeout, uuid = () => crypto.randomUUID() } = {}) {
  // 「拿着的消息」：最近一页 + 往前翻出来的几页，按 homeMessageId 拼成一串（pagedHistory 管拼）。
  // 家桥的行没有整数 id，homeMessageId 是唯一身份；老桥行没它 ⇒ mergeLatest 退化整串替换、不翻页。
  const keyOf = row => row?.homeMessageId ?? null;
  // 快照路同规矩：家里群每一行带着它自己那一行的记号 `before`（拿它当 before 翻回的正好是
  // 这一行之前那一页）——壳子家那串是家铸的 base64url、外面那种家是行号，这一层不拼不铸、原文照递。
  // 按行裁掉头上的行以后，older 跟着改成新串头那行带来的记号，原来是 null 也一样改（裁掉的行就是
  // 「还有更早的」的证据）；新串头没有记号（家没存的行 / 老家桥的行）⇒ 往后裁到第一条有的；
  // 一条都没有 ⇒ 照上限裁、older 置 null（本来就翻不了）。
  // 直播那一路和快照那一路都用这一个（⛔ 另写一份）：什么时候调由调用方照 trim 的 out.rowTrimmed 认
  // （快照路并进来串可能变长，长短比认不出「裁了」）；整段裁不调——段头 olderAfter 本来就接对。
  // ⛔ 只在这里做：单聊/工单群的 older 照旧不透明（pagedHistory 不拼不铸）；⛔ 不补读中间那段。
  const fixOlderAfterTrim = next => {
    if (!next.rows.length) return next;
    let at = 0;
    while (at < next.rows.length && (next.rows[at].before ?? null) == null) at++;
    if (at >= next.rows.length) return { ...next, older: null };   // 一行记号都没有：照上限裁完的留着，翻不了
    const rows = next.rows.slice(at);
    const older = rows[0].before;
    return { ...next, rows, older, segments: next.segments.length ? [{ firstId: keyOf(rows[0]), olderAfter: older }, ...next.segments.slice(1)] : [] };
  };
  let held = emptyHeld();
  const pagingOf = h => ({ older: h.older, reading: h.reading, failed: h.failed, unsupported: h.unsupported });
  let state = { enabled: false, connected: false, name: null, members: [], roster: [], messages: [], outbox: [], unread: 0, draft: '', disconnectedAt: null, paging: pagingOf(held) };
  let closed = false, visible = false, initialized = false, online = false, localReady = false;
  let generation = 0, subscription, retryTimer, loading;
  const snapshotReads = createRetainedSelection({ revision: () => generation, project: state => state.data, cacheLimit: 0 });
  const pageReads = createRetainedSelection({ revision: () => `${generation}:${held.epoch}`, project: state => state.data, cacheLimit: 0 });
  const invalidateSnapshot = () => { loading = null; snapshotReads.select(null, { reset: true }); };
  let keepIds = [];   // 刷新裁剪要保的行（组件经 noteKeep 报：记着位置的那条 + 屏上露着的）
  const timers = new Map();
  const emit = patch => { if (!closed) { state = { ...state, ...patch }; publish(state); } };
  const connected = value => emit({ connected: value, disconnectedAt: value ? null : state.disconnectedAt ?? now() });
  // 最近一页（快照）和直播一行都过这里：回声销账、未读只数这一把里没见过的；发出的消息串 = 拿着的整串。
  const reconcile = (messages, next) => {
    const echoes = new Set(messages.map(message => message.clientMessageId).filter(Boolean));
    for (const id of echoes) { cancel(timers.get(id)); timers.delete(id); }
    const known = new Set(state.messages.map(message => keyOf(message) ?? message.id));
    const unread = visible ? 0 : state.unread + (initialized ? messages.filter(message => !known.has(keyOf(message) ?? message.id) && !message.system).length : 0);
    held = next(held);
    emit({ messages: held.rows, paging: pagingOf(held), outbox: state.outbox.filter(message => !echoes.has(message.clientMessageId)), unread });
  };
  const snapshot = (data, buffered = []) => {
    const messages = new Map((data.messages || []).map(message => [message.id, message]));
    for (const message of buffered) messages.set(message.id, message);
    state = { ...state }; delete state.kind;
    emit({ enabled: data.enabled === true, name: data.name, members: data.members || [], roster: data.roster || [], ...(Object.hasOwn(data, 'kind') ? { kind: data.kind } : {}) });
    const rows = data.enabled === true ? [...messages.values()] : [];
    // 往前翻出的几页在刷新里活下来；刷新并完照同一个上限裁，要保的由组件经 noteKeep 报上来
    reconcile(rows, current => { const out = {}; const next = mergeLatest(current, rows, data.older ?? null, keyOf, new Set(keepIds), out); return out.rowTrimmed ? fixOlderAfterTrim(next) : next; });   // 快照路按行裁了也照同一个改记号
    initialized = true;
    connected(data.enabled === true && data.connected === true && localReady);
  };
  const refresh = version => {
    if (closed || version !== generation) return;
    cancel(retryTimer); retryTimer = null;
    const job = { version, messages: [] }; loading = job;
    snapshotReads.select(job, { reset: true });
    return snapshotReads.run('snapshot', async ({ readStep, commit }) => {
      const data = await readStep(() => client.api('/api/home-group', { cache: 'no-store' }));
      commit({ job, data });
    }, { onError(error, { publish }) { publish({ data: { job, error } }); }, onSettled() { if (loading === job) loading = null; } });
  };
  let snapshotReply;
  snapshotReads.subscribe(reply => {
    if (!reply || reply === snapshotReply) return;
    snapshotReply = reply;
    const { job, data, error } = reply;
    if (!error) {
      snapshot({ ...data, ...job.roster }, job.messages);
      if (state.enabled && !subscription) startStream(job.version);
    } else if (error.status === 404) snapshot({ enabled: false, messages: [] });
    else {
      connected(false);
      retryTimer = schedule(() => refresh(job.version), 5000);
    }
  });
  const startStream = version => {
    subscription = stream({ route: '/api/home-group/events', getConnection: client.connection,
      onState(value) {
        if (closed || version !== generation) return;
        if (value !== 'connected') { invalidateSnapshot(); connected(false); }
      },
      onEvent(event) {
        if (closed || version !== generation) return;
        if (event.type === 'snapshot') {
          invalidateSnapshot(); snapshot(event);
        } else if (event.type === 'message') {
          if (!state.enabled) return;
          loading?.messages.push(event.message);
          // 直播入口也照同一个上限裁，不能让消息数一直增长。
          reconcile([event.message], current => { const appended = appendRow(current, event.message, keyOf, row => row.id); const out = {}; const trimmed = trim(appended, keyOf, new Set(keepIds), out); return out.rowTrimmed ? fixOlderAfterTrim(trimmed) : trimmed; });
        } else if (event.type === 'roster') {
          if (!state.enabled) return;
          const membership = { members: event.members, roster: event.roster };
          if (loading) loading.roster = membership;
          emit(membership);
        } else if (event.type === 'connection') {
          if (event.connected) refresh(version);
          else { invalidateSnapshot(); connected(false); }
        }
      },
    });
  };
  // 往前读一页：桥没这个口子（501）记 unsupported——不再读、不当失败重试；
  // invalid_before / 断线 ⇒ failed，顶上那行「点一下再试」。这一路不裁，裁只在快照刷新那一路。
  const loadOlder = async () => {
    if (closed || !state.enabled || held.unsupported || held.older == null || held.reading) return;
    const seamId = held.rows.length ? keyOf(held.rows[0]) : null, before = held.older;
    pageReads.select(before, { reset: true });
    held = markReading(held); emit({ paging: pagingOf(held) });
    await pageReads.run('older', async ({ readStep, commit }) => {
      const page = await readStep(() => client.api(`/api/home-group/history?before=${encodeURIComponent(before)}&limit=200`));
      if (held.rows.length && keyOf(held.rows[0]) === seamId) commit({ page });
    }, { onError(error, { publish }) { publish({ data: { error } }); } });
    if (!closed && held.reading) { held = { ...held, reading: false }; emit({ paging: pagingOf(held) }); }
  };
  let pageReply;
  pageReads.subscribe(reply => {
    if (!reply || reply === pageReply) return;
    pageReply = reply;
    if (reply.error) held = reply.error.status === 501 ? { ...held, reading: false, unsupported: true } : markFailed(held);
    else held = prependPage(held, reply.page, keyOf);
    emit({ messages: held.rows, paging: pagingOf(held) });
  });
  const restart = () => {
    generation++; invalidateSnapshot(); subscription?.close(); subscription = null; cancel(retryTimer);
    online = ['ready', 'connecting'].includes(client.device()?.state);
    connected(false);
    if (online) refresh(generation);
  };
  const unsubscribe = client.subscribe(restart);
  const send = (text, replaceId, attachments = []) => {
    if (closed || !state.enabled || !state.connected || (!text.trim() && !attachments.length)) return false;
    if (replaceId && !state.outbox.some(message => message.clientMessageId === replaceId && ['failed', 'unconfirmed-expired'].includes(message.delivery))) return false;
    const clientMessageId = uuid();
    const started = now();
    const mousecrew = state.kind === 'mousecrew';
    const row = { id: clientMessageId, clientMessageId, content: text, time: new Date(started).toISOString(), timeSource: 'local', displayName: '你', system: false, attachments: attachments.map(item => ({ name: item.name })), delivery: 'sending', ...(attachments.length ? { pendingAttachments: attachments } : {}) };
    cancel(timers.get(replaceId)); timers.delete(replaceId);
    emit({ outbox: [...state.outbox.filter(message => message.clientMessageId !== replaceId), row], ...(replaceId ? {} : { draft: '' }) });
    const waitForEcho = () => {
      if (closed || !state.outbox.some(message => message.clientMessageId === clientMessageId)) return;
      timers.set(clientMessageId, schedule(() => {
        timers.delete(clientMessageId);
        emit({ outbox: state.outbox.map(message => message.clientMessageId === clientMessageId && message.delivery !== 'failed' ? { ...message, delivery: 'unconfirmed-expired' } : message) });
      }, 60_000));
    };
    if (!mousecrew) waitForEcho();
    Promise.resolve().then(() => client.api('/api/home-group/chat', { method: 'POST', body: { message: text, clientMessageId, ...(attachments.length ? { attachments } : {}) } })).then(() => {
      if (mousecrew) waitForEcho();
    }).catch(error => {
      if (closed) return;
      const uncertain = !Number.isInteger(error.status) || error.status === 502;
      if (!uncertain) { cancel(timers.get(clientMessageId)); timers.delete(clientMessageId); }
      emit({ outbox: state.outbox.map(message => message.clientMessageId !== clientMessageId ? message : {
        ...message, delivery: uncertain ? (!mousecrew && now() - started >= 60_000 ? 'unconfirmed-expired' : 'unconfirmed') : 'failed',
        error: uncertain ? null : error.message || `HTTP ${error.status}`,
      }) });
      if (uncertain && mousecrew) waitForEcho();
    });
    return true;
  };
  restart();
  return {
    snapshot: () => state,
    setVisible(value) { visible = value; if (value && state.unread) emit({ unread: 0 }); },
    setLocalReady(value) {
      if (localReady === value) return;
      localReady = value;
      if (!value) connected(false);
      else if (online) refresh(generation);
    },
    setDraft(value) { emit({ draft: value }); },
    loadOlder,
    noteKeep(ids) { keepIds = Array.isArray(ids) ? ids : []; },
    send: attachments => send(state.draft, null, attachments),
    retry(id) { const message = state.outbox.find(item => item.clientMessageId === id); return message ? send(message.content, id, message.pendingAttachments) : false; },
    close() { closed = true; snapshotReads.dispose(); pageReads.dispose(); subscription?.close(); unsubscribe(); cancel(retryTimer); for (const timer of timers.values()) cancel(timer); timers.clear(); },
  };
}
