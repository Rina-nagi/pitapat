import { createMeetingReader } from './meetingReader.js';
import { createPagedSelection } from './pagedSelection.js';
import { emptyHeld, mergeLatest, prependPage, markReading, markFailed } from './pagedHistory.js';

async function readMeetingPage(client, route, field, signal) {
  const data = await client.api(route, { cache: 'no-store', ...(signal ? { signal } : {}) });
  if (!Array.isArray(data[field])) throw new Error(`${field === 'meetings' ? '会议列表' : '会议消息'}格式不正确`);
  return data;
}

const rowId = row => row.id;
const pagingOf = ({ older, reading, failed, unsupported, epoch }) => ({ older, reading, failed, unsupported, epoch });
const replaceRoom = (rows, room) => rows.map(item => item.id === room.id ? room : item);

function createMeetingList(client, { connected, snapshot, emit, reason }) {
  let pages;
  const reader = createMeetingReader('meetings', async () => {
    pages?.dispose();
    const own = createPagedSelection((cursor, signal) => readMeetingPage(client,
      `/api/meetings${cursor === null ? '' : `?cursor=${encodeURIComponent(cursor)}`}`, 'meetings', signal),
    { rowsOf: page => page.meetings, keyOf: room => room.id });
    pages = own;
    own.subscribe(({ data, loading, error }) => emit({
      ...(data ? { meetings: data.rows, listLoaded: true, listNextCursor: data.page.nextCursor ?? null,
        endedTotal: data.page.endedTotal ?? data.rows.filter(room => room.status === 'ended' && !room.closing).length } : {}),
      listMoreReading: !!data && loading, listMoreError: data && error ? reason(error) : '',
    }));
    await own.start();
    const result = own.snapshot();
    if (result.error) throw result.error;
    return result.data;
  }, {
    canRead: connected, loading: listReading => emit({ listReading }),
    accept: () => emit({ listError: '' }), fail: error => emit({ listError: reason(error) }),
  });
  const invalidate = () => { reader.invalidate(); pages?.dispose(); pages = null; emit({ listReading: false, listMoreReading: false }); };
  const refresh = () => {
    if (!snapshot().listReading && pages?.snapshot().loading) { pages.dispose(); pages = null; emit({ listMoreReading: false }); }
    return reader.refresh();
  };
  return {
    refresh, invalidate,
    more() {
      if (!connected() || snapshot().listReading) return;
      return pages?.snapshot().data ? pages.more() : refresh();
    },
    rename(room) {
      reader.invalidate();
      const update = data => ({ ...data, rows: replaceRoom(data.rows, room) });
      if (pages?.snapshot().data) pages.edit(update, update);
      else { pages?.dispose(); pages = null; }
      emit({ meetings: replaceRoom(snapshot().meetings, room), listReading: false });
    },
    dispose() { reader.dispose(); pages?.dispose(); },
  };
}

export function createMeetingRoomState(client, publish) {
  let state = { meetings: [], listLoaded: false, listReading: false, listError: '', listNextCursor: null, endedTotal: 0, listMoreReading: false, listMoreError: '', selected: null, room: null, messages: [], paging: pagingOf(emptyHeld()), historyLoaded: false, historyReading: false, historyError: '', connected: false, draft: '', pending: '', actionError: '' };
  let closed = false, active = true, generation = 0, history, olderReader, held = emptyHeld(), keep = new Set();
  const drafts = new Map(), actions = new Map();
  const emit = patch => { if (!closed) { state = { ...state, ...patch }; publish(state); } };
  const connected = () => !closed && state.connected;
  const usable = () => active && connected();
  const path = id => `/api/meetings/${encodeURIComponent(id)}`;
  const reason = error => error?.message || '请求没有成功，请重试。';
  const applyHeld = value => { held = value; emit({ messages: held.rows, paging: pagingOf(held) }); };
  const list = createMeetingList(client, { connected, snapshot: () => state, emit, reason });
  const readList = list.refresh;
  const readHistory = () => history?.refresh() ?? Promise.resolve();
  const createOlderReader = id => {
    let edge;
    const release = () => { if (held.reading) applyHeld({ ...held, reading: false }); };
    const seamChanged = () => held.epoch !== edge.epoch || held.rows[0]?.id !== edge.first;
    return createMeetingReader(id, () => {
      edge = { epoch: held.epoch, first: held.rows[0]?.id };
      return readMeetingPage(client, `${path(id)}/history?limit=200&before=${encodeURIComponent(held.older)}`, 'messages');
    }, {
      canRead: usable, loading: reading => { if (!reading) release(); },
      accept: page => {
        if (seamChanged()) { release(); return; }
        applyHeld('older' in page ? prependPage(held, page, rowId) : { ...held, older: null, reading: false, unsupported: true });
      },
      fail: () => { if (seamChanged()) release(); else applyHeld(markFailed(held)); },
    });
  };
  const select = id => {
    if (state.selected === id) return;
    history?.dispose(); olderReader?.dispose(); held = emptyHeld(); keep = new Set();
    history = id ? createMeetingReader(id, () => readMeetingPage(client, `${path(id)}/history?limit=200`, 'messages'), {
      canRead: usable, loading: historyReading => emit({ historyReading }),
      accept: data => {
        applyHeld({ ...mergeLatest(held, data.messages, data.older, rowId, keep), unsupported: !('older' in data) });
        emit({ room: 'meeting' in data ? data.meeting : undefined, historyLoaded: true, historyError: '' });
      },
      fail: error => emit({ historyError: reason(error), ...(error.status === 404 ? { room: null } : {}) }),
    }) : null;
    olderReader = id ? createOlderReader(id) : null;
    emit({ selected: id, room: undefined, messages: [], paging: pagingOf(held), historyLoaded: false, historyError: '', historyReading: false, draft: drafts.get(id) || '', pending: actions.get(id)?.kind || '', actionError: actions.get(id)?.error || '' });
    readHistory();
  };
  const readOlder = () => {
    if (!usable() || held.unsupported || held.older == null || held.reading) return;
    applyHeld(markReading(held));
    return olderReader.refresh();
  };
  const refresh = () => Promise.all([readList(), readHistory()]);
  const refreshAfterAction = id => state.selected === id ? refresh() : list.refresh();
  const currentRoom = () => state.room === undefined ? state.meetings.find(room => room.id === state.selected) : state.room;
  const setDraft = value => { if (state.selected) { drafts.set(state.selected, value); emit({ draft: value }); } };
  const action = async (kind, route, method, options, onSuccess) => {
    const id = state.selected;
    if (!id || !usable() || actions.get(id)?.kind) return false;
    if (currentRoom()?.closing && (kind === 'close' || kind === 'pause')) return false;
    const job = { kind, error: '' }; actions.set(id, job);
    emit({ pending: kind, actionError: '' });
    try {
      await client.api(`${path(id)}${route}`, { method, ...options });
      if (closed) return false;
      onSuccess?.(id);
      job.error = '';
      await refreshAfterAction(id);
      return true;
    } catch (error) {
      if (closed) return false;
      if (error.status === 409 && error.code === 'meeting_closing') {
        await refreshAfterAction(id);
      } else job.error = `${kind === 'chat' ? '没发出去：' : ''}${reason(error)}`;
      return false;
    } finally {
      job.kind = '';
      if (!closed && state.selected === id && actions.get(id) === job) emit({ pending: '', actionError: job.error, draft: drafts.get(id) || '' });
    }
  };
  const rename = async (id, topic) => {
    if (!usable()) throw new Error('连上这台设备以后才能改名。');
    const epoch = generation;
    const data = await client.api(path(id), { method: 'PATCH', body: { topic } });
    if (closed || epoch !== generation) throw new Error('连接已改变，请重新读取会议列表。');
    list.rename(data.meeting);
    if (state.selected === id) { history?.invalidate(); emit({ room: data.meeting, historyReading: false }); }
    return data.meeting;
  };
  const send = () => {
    const text = state.draft;
    if (!text.trim()) return Promise.resolve(false);
    return action('chat', '/chat', 'POST', { body: { message: text } }, id => {
      if (drafts.get(id) === text) drafts.set(id, '');
      if (state.selected === id) emit({ draft: drafts.get(id) || '' });
    });
  };
  const invalidate = () => {
    generation++; list.invalidate(); history?.invalidate(); olderReader?.invalidate();
    applyHeld({ ...held, reading: false });
    emit({ connected: false, historyReading: false });
  };
  return {
    snapshot: () => state,
    select, setDraft, send, rename, refresh, readList, readHistory: () => readHistory(), readOlder,
    readMoreMeetings: list.more, reportKeep: ids => { keep = new Set(ids); },
    setReady(value) {
      if (state.connected === value) return;
      if (!value) { invalidate(); return; }
      emit({ connected: true }); refresh();
    },
    setActive(value) {
      if (active === value) return;
      active = value; generation++;
      history?.invalidate(); olderReader?.invalidate(); applyHeld({ ...held, reading: false });
      emit({ historyReading: false });
      if (value) refresh();
    },
    notify(ids) {
      if (!connected() || !ids.length) return;
      readList();
      if (ids.includes(state.selected)) readHistory();
    },
    async enterCreated(room, opening) {
      emit({ meetings: [...state.meetings.filter(item => item.id !== room.id), room] });
      select(room.id); setDraft(opening);
      await send();
      return room.id;
    },
    pause: () => action('pause', '/pause', 'POST'),
    finish: scribe => action('close', '/close', 'POST', { body: { scribe } }),
    addMember: member => action('members', '/members', 'POST', { body: { member } }),
    removeMember: id => action('members', `/members/${encodeURIComponent(id)}`, 'DELETE'),
    clearError() { const job = actions.get(state.selected); if (job) job.error = ''; emit({ actionError: '' }); },
    invalidate,
    close() { closed = true; list.dispose(); history?.dispose(); olderReader?.dispose(); },
  };
}
