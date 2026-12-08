import { createLiveFeed, supportsLiveFeed } from './liveFeed.js';
import { approvalEvent, emptyRoom, feedDownRoom, roomEvent, sameRoundIds } from './roomEvents.js';
import { finishTurn, replaceTurnSnapshot } from './messages.js';
import { mergeStoredMessage } from './storedMessage.js';
import { createRoomProjection } from './roomProjection.js';
import { arrivalMark } from './arrivalOrder.js';
import { turnRunning } from './windowStatus.js';
import { pickWindowSettings } from './windowSettingsFields.js';

// The one place that holds every window's live state, projects it onto what the App
// repaints, and keeps the device's single total feed. `hooks` is filled by the caller
// after its per-window readers exist; nothing here runs before that.
export function createCrewLive({ client, connection, subscribeSSE, setRooms, setLiveFeed, setApprovalStream, showChannelState,
  setAgents, setSessions, setRestoredDrafts, activeId, isAvailable, bumpVersion, bumpState,
  roundWrites, hooks }) {
  const store = new Map(), roundStreams = new Map(), queues = new Map();
  const opened = new Set(), expired = new Set(), deferred = new Map(), deferredInterjections = new Map();
  const held = new Map(), feedCursor = { server: null, last: -1 }, lastFrameAt = new Map();
  let knownIds = new Set(), visible = null, activated = null, roomFeed = null, feedGeneration = 0, feedLive = false, statusReady = false;
  const supported = () => supportsLiveFeed(client.device());
  // 「这台设备跟得上看着那扇」：有总通道看它连没连上；旧后台看最近一次状态轮询成没成。
  // 实时与否只看 liveFeed，这条只决定能不能发、确认卡能不能点。
  const readyForView = () => feedLive || (!supported() && statusReady);
  setRooms({});
  setLiveFeed(supported() ? 'connecting' : 'unsupported');
  const { publish, reproject, write, update, drop, keep, room, withVisible } = createRoomProjection({
    store, activeId, isKnown: id => !knownIds.size || knownIds.has(id), readyForView, setRooms });

  const clearRoundStream = id => {
    const stream = roundStreams.get(id), write = roundWrites.current.get(client.key('round', id));
    if (stream && write?.stream === stream) { write.echo = false; write.collecting = false; }
    roundStreams.delete(id);
  };
  // 通道开着时，名单上每扇窗在这条连接上初始化一次：挂轮次配对（才认得出自己撤回 / 重新生成的回声），
  // 审批待读清掉、等这条连接上的快照。名单可能比 hello 晚到，所以接流和名单到都走这里；
  // 断着时不挂，等下一次接流挂新的；已经初始化过的窗不再动，它随后拿到的审批快照留着。
  const joinFeed = () => {
    for (const id of knownIds) if (feedLive && !roundStreams.has(id)) {
      roundStreams.set(id, {});
      update(id, room => room.approvalsReady === false ? room : { ...room, approvalsReady: false });
    }
  };
  // 别的窗的事件只记「回来时读」，不在这儿发按窗口的请求。
  const defer = (kind, id) => { if (!deferred.has(id)) deferred.set(id, new Set()); deferred.get(id).add(kind); };
  const readNow = (kind, id) => {
    if (kind === 'history') hooks.loadHistory(id);
    else if (kind === 'rounds') hooks.loadRounds(id);
    else if (kind === 'todo') hooks.loadTodo(id);
    else if (kind === 'background-tasks') hooks.loadBackgroundTasks(id);
    else if (kind === 'sessions') hooks.loadSessions(id);
  };
  // 第一次打开某扇窗读一页历史、轮次、待办、后台任务；开过的窗切回来不读历史（消息在 store 里）。
  // 旧后台没有总通道，只能照老样子每次切过来读一次。
  const openWindow = id => {
    const first = !opened.has(id) || expired.has(id) || !supported();
    if (first) { opened.add(id); expired.delete(id); hooks.loadHistory(id); hooks.loadRounds(id); hooks.loadTodo(id); hooks.loadBackgroundTasks(id); hooks.loadSessions(id); }
    else hooks.loadRounds(id);
    const waiting = deferred.get(id); deferred.delete(id);
    for (const kind of waiting || []) readNow(kind, id);
    const interjections = deferredInterjections.get(id);
    if (interjections) { deferredInterjections.delete(id); void hooks.readInterjections(id, interjections); }
  };
  const activate = id => {
    if (visible && visible !== id) hooks.roomReads.invalidateRounds(visible);
    visible = id;
    activated = id && knownIds.has(id) ? id : null;
    if (id) {
      if (!store.has(id)) store.set(id, emptyRoom(id));
      publish(id, store.get(id), true);
      if (activated) openWindow(id);
    }
    setApprovalStream(readyForView() && id ? id : null);
  };
  // 状态轮询的结果只对旧后台有用；有总通道的设备照旧只看那条流。名单到（status 成功）
  // 和轮询失败这两头分别由 prune 和 useCrew 的失败回调叫到。
  const statusUp = () => {
    if (supported()) return;
    statusReady = true;
    reproject();
    setApprovalStream(activeId() || null);
  };
  const statusDown = () => {
    if (supported()) return;
    statusReady = false;
    setApprovalStream(null);
    reproject();
  };
  // 所有窗口的事件都往 store 里喂；只有看着的那扇整页重画，别的窗改粗状态才重画，
  // 按窗口的那几个读请求也留给「回来时」。
  const reloadRounds = (id, event, active) => {
    if (!(['reply', 'done', 'failure', 'error', 'session', 'seat'].includes(event.type)
      || event.type === 'state' && !turnRunning(event.state)
      || event.type === 'compaction' && event.phase !== 'start')) return;
    if (active) hooks.loadRounds(id); else defer('rounds', id);
  };
  const applyQueue = (id, event, active) => {
    if (event.type !== 'queue:update') return;
    const previous = queues.get(id)?.messages || [];
    queues.set(id, event); bumpVersion();
    const queued = new Set((event.messages || []).filter(item => item.interjection === true).map(item => item.id));
    const gone = new Set(previous.filter(item => item.interjection === true && !queued.has(item.id)).map(item => item.id));
    if (!gone.size) return;
    if (active) void hooks.readInterjections(id, gone);
    else deferredInterjections.set(id, new Set([...(deferredInterjections.get(id) || []), ...gone]));
  };
  const applyAgentState = (id, event, active) => {
    if (event.type === 'state' || event.type === 'settings') {
      setAgents(current => current[id] ? { ...current, [id]: { ...current[id], ...(event.type === 'state' ? { state: event.state } : pickWindowSettings(event)) } } : current);
    }
    if (event.type === 'settings') { bumpVersion(); hooks.loadStatus(); }
    if (event.type === 'quota') hooks.mergeQuota(event);
    if (active && (['reply', 'error'].includes(event.type) || (event.type === 'state' && !turnRunning(event.state)))) hooks.delayedHistory(id);
  };
  const applySession = (id, event, active) => {
    if (event.type !== 'session' && event.type !== 'seat') return;
    bumpVersion(); hooks.loadStatus(); hooks.loadWorkspaces();
    if (active) {
      setSessions(current => ({ ...current, [id]: null }));
      hooks.loadTodo(id); hooks.loadBackgroundTasks(id);
      if (event.type === 'session') { hooks.loadSessions(id); hooks.loadHistory(id); }
    } else {
      defer('todo', id); defer('background-tasks', id);
      if (event.type === 'session') defer('sessions', id);
    }
  };
  // 所有窗口的事件都往 store 里喂；只有看着的那扇整页重画，别的窗改粗状态才重画，
  // 按窗口的那几个读请求也留给「回来时」。
  const applyEvent = (id, event) => {
    if (event.type === 'message:stored') { update(id, room => mergeStoredMessage(room, event.message)); return; }
    if (event.type === 'companion-relay') return hooks.companionRelay(event);
    const active = id === activeId();
    if (event.type === 'session' || event.type === 'seat') hooks.roomReads.invalidateRounds(id);
    if (event.type === 'rounds:removed') {
      const write = roundWrites.current.get(client.key('round', id));
      const paired = write?.echo && write.stream === roundStreams.get(id)
        && (write.messageIds ? sameRoundIds(write.messageIds, event.messageIds) : event.messageIds.includes(write.messageId));
      if (paired) { write.echo = false; write.collecting = false; write.eventIds = event.messageIds; }
      hooks.removeRounds(id, event.messageIds, paired ? write.removal : null);
    }
    reloadRounds(id, event, active);
    applyQueue(id, event, active);
    if (event.type === 'interjection' && event.status === 'undelivered') {
      setRestoredDrafts(current => [...current, { agent: id, text: event.text }]);
    }
    if (['todo', 'session', 'seat'].includes(event.type)) hooks.roomReads.invalidate('todo', id);
    if ((event.type === 'background-task' && event.action === 'snapshot') || ['session', 'seat'].includes(event.type)) hooks.roomReads.invalidate('background-tasks', id);
    if (['state', 'context', 'speed', 'compaction', 'session', 'seat', 'approval', 'approval:resolved', 'settings', 'shell:start', 'shell:done'].includes(event.type)) bumpState();
    if (event.type === 'approval' || event.type === 'approval:resolved') {
      write(id, room => approvalEvent(room, event));
    } else {
      const write = roundWrites.current.get(client.key('round', id)), collect = write?.collecting && active;
      if (write && (['done', 'failure', 'error'].includes(event.type) || event.type === 'state' && !turnRunning(event.state))) write.collecting = false;
      update(id, room => {
        const next = roomEvent(room, event);
        if (collect && next.active) write.unrecorded.add(next.active);
        return next;
      });
    }
    applyAgentState(id, event, active);
    applySession(id, event, active);
  };
  // The status list names the windows; the feed may speak about a window it adds before
  // that list arrives. Keep those frames for the next list instead of dropping them (the
  // cursor has already moved past them) — and drop them if the list never names that id.
  const receive = (id, event) => {
    if (!isAvailable()) return;
    lastFrameAt.set(id, arrivalMark());
    if (knownIds.size && !knownIds.has(id)) {
      const queue = held.get(id);
      if (queue) queue.push(event); else held.set(id, [event]);
      return;
    }
    applyEvent(id, event);
  };

  // 一条总通道：断了照样显断开、不拆窗、不清手上的消息；重连带 server+since 只补缺口。
  const markFeedDown = () => {
    feedLive = false;
    setApprovalStream(null);
    queues.clear();
    hooks.companionRelay(null);
    for (const id of knownIds) {
      clearRoundStream(id);
      hooks.roomReads.invalidate('background-tasks', id);
      update(id, feedDownRoom);
    }
  };
  const stop = () => {
    roomFeed?.close(); roomFeed = null; feedGeneration++;
    statusReady = false;
    // 设备的能力会后来才报（手机页挂上时还没读到 /healthz），没连上时也要跟着它改。
    setLiveFeed(supported() ? 'connecting' : 'unsupported');
    if (!feedLive) { reproject(); return; }
    markFeedDown();
  };
  const start = () => {
    if (!supported() || roomFeed || !isAvailable()) return;
    const generation = ++feedGeneration;
    const guard = () => generation === feedGeneration && isAvailable();
    roomFeed = createLiveFeed({
      cursor: feedCursor,
      subscribe: options => subscribeSSE({ ...options, getConnection: connection, fetchImpl: client.fetch }),
      onOpen: () => {
        if (!guard()) return;
        feedLive = true; setLiveFeed('live');
        joinFeed();
        setApprovalStream(activeId() || null);
        showChannelState('window', true);
        reproject();
        hooks.loadStatus();
      },
      onClose: detail => {
        if (!guard() || !feedLive) return;
        setLiveFeed('connecting');
        markFeedDown();
        showChannelState('window', false, detail);
      },
      onReset: () => {
        if (!guard()) return;
        for (const id of knownIds) {
          expired.add(id);
          clearRoundStream(id);
          update(id, room => finishTurn(room, 'incomplete', true));
        }
        if (visible && knownIds.has(visible)) {
          const reopened = expired.has(visible) || !opened.has(visible) || !supported();
          if (reopened) openWindow(visible);
          else { hooks.loadRounds(visible); hooks.loadTodo(visible); hooks.loadBackgroundTasks(visible); hooks.loadSessions(visible); }
        }
      },
      onTurn: (id, turn) => {
        if (!guard() || typeof id !== 'string') return;
        lastFrameAt.set(id, arrivalMark());
        if (turn) write(id, room => replaceTurnSnapshot(room, turn));
      },
      onStale: (id, turn) => {
        if (!guard() || typeof id !== 'string') return;
        lastFrameAt.set(id, arrivalMark());
        write(id, room => turn ? replaceTurnSnapshot(room, turn) : finishTurn(room, 'incomplete', true));
        expired.add(id);
        if (id === activeId()) hooks.loadHistory(id);
      },
      onEvent: (id, event) => receive(id, event),
    });
  };
  // 名单一变：不再存在的窗从存储和画面上一起拿掉；它在这条连接上的轮次配对当场作废，
  // 不然断线只清名单上的窗，它再回到名单时会接着用旧连接的配对。
  const prune = (ids, sampledAt) => {
    knownIds = ids;
    for (const id of [...roundStreams.keys()]) if (!ids.has(id)) clearRoundStream(id);
    joinFeed();
    const late = id => { const at = lastFrameAt.get(id); return at != null && sampledAt != null && at > sampledAt; };
    for (const [id, queue] of held) {
      if (!ids.has(id)) { if (!late(id)) held.delete(id); continue; }
      held.delete(id);
      for (const event of queue) applyEvent(id, event);
    }
    keep(knownIds);
    for (const id of [...store.keys()]) if (!knownIds.has(id) && !late(id)) { store.delete(id); opened.delete(id); }
    setRooms(current => Object.fromEntries(Object.entries(current).filter(([id]) => knownIds.has(id))));
    if (visible && !knownIds.has(visible)) { visible = null; activated = null; }
    statusUp();
  };
  const forget = id => {
    clearRoundStream(id);
    knownIds.delete(id); store.delete(id); drop(id); opened.delete(id); expired.delete(id); held.delete(id);
    deferred.delete(id); deferredInterjections.delete(id);
    if (visible === id) { visible = null; activated = null; }
  };
  return { publish, write, update, room, withVisible, activate, start, stop, receive, prune, forget, defer, mark: arrivalMark,
    clearRoundStream, roundStreams, queues, knownIds: () => knownIds, isSupported: () => supported(), isLive: () => feedLive,
    isReady: () => readyForView(), statusDown, needsActivation: () => Boolean(visible && !activated),
    clear: () => { roomFeed?.close(); roomFeed = null; feedGeneration++; } };
}