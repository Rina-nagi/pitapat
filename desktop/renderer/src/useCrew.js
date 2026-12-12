import { WindowAvatarCache, renameWindow, saveWindowAvatar, archiveWindow } from './profileActions.js';
import { historyMessages, reconcileHistory, removeRoundMessages, roundMessageMatches } from './messages.js';
import { groupRowMessages } from './groupMessages.js';
import { resetCreditOutcomes, resetCreditFailure } from './resetCreditResult.js';
import { useEffect, useRef, useState } from 'react';
import { emptyOrders, applyOrderList, applyOrderRead } from './orders.js';
import { commandNameOf } from './commands.js';
import { subscribeSSE } from './sse.js';
import { emptyHeld, mergeLatest, prependPage, markFailed, markReading } from './pagedHistory.js';
import { createNoticeWriter } from './deviceStatusNotice.js';
import { approvalEvent, beginPendingSend, clearPendingSend, emptyRoom, mergeQuota, roomEvent } from './roomEvents.js';
import { changeCrewRound } from './crewRoundActions.js';
import { changeCrewSession } from './crewSessionChange.js';
import { createCrewLive } from './crewLive.js';
import { createCrewHistoryRefresh } from './crewHistoryRefresh.js';
import { createCrewStatus } from './crewStatus.js';
import { resumeSideWindowError } from './crewErrors.js';
import { attachmentType } from './attachmentType.js';
import { readAttachmentLimits } from './attachmentLimits.js';
import { createAttachmentPolicyReader, createCrewRoomReaders } from './crewSelectionReads.js';
import { createSeatReads, seatAgent } from './crewSeats.js';
import { createCrewProfile } from './crewProfile.js';
import { encodeAttachment } from './attachmentEncode.js';
import { canLogin } from './loginTransport.js';
import { useSubmitEach } from './useSubmit.js';
import { useSideDirectory } from './sideDirectory.js';
import { windowWorkspace } from './sideWindows.js';
import { pickWindowSettings } from './windowSettingsFields.js';
import { useCrewWorkspaces } from './useCrewWorkspaces.js';

const validMeetingRequest = request => request && typeof request.id === 'string' && typeof request.topic === 'string' && typeof request.requester === 'string' && Array.isArray(request.members) && request.members.every(id => typeof id === 'string') && ['pending', 'approved', 'rejected'].includes(request.status);

export default function useCrew(client, activeId) {
  const { api, connection, readWindowAvatar, bridge } = client;
  const [projectRevision, setProjectRevision] = useState(0), [projectsReady, setProjectsReady] = useState(false);
  const [agents, setAgents] = useState({}), [agentsReady, setAgentsReady] = useState(false);
  const [sideWindows, setSideWindows] = useState(null), [sideWindowQueued, setSideWindowQueued] = useState(null), [sideWindowWorkspaces, setSideWindowWorkspaces] = useState(null);
  const [providerLabels, setProviderLabels] = useState(null), providerRead = useRef(null);
  const [avatars, setAvatars] = useState({});
  const [rooms, setRooms] = useState({});
  const [group, setGroup] = useState([]);
  const [meetingRequests, setMeetingRequests] = useState([]), [meetingRequestsReady, setMeetingRequestsReady] = useState(false);
  const meetingCache = useRef(new Map()), meetingWrites = useRef(new Map()), meetingReady = useRef(false);
  const publishMeetings = () => setMeetingRequests([...meetingCache.current.values()]);
  const setMeetingReady = value => { meetingReady.current = value; setMeetingRequestsReady(value); };
  const applyMeeting = request => {
    if (!validMeetingRequest(request)) return false;
    const previous = meetingCache.current.get(request.id);
    // A late pending event must not revive a handled request. A full result may
    // replace the generic tombstone inferred from absence in a pending snapshot.
    if (previous && (['approved', 'rejected'].includes(previous.status) || (previous.status === 'resolved' && request.status === 'pending'))) return true;
    meetingCache.current.set(request.id, request); publishMeetings(); return true;
  };
  const [orderCollection, setOrderCollection] = useState(emptyOrders);
  const orderSequence = useRef(0);
  const [quotas, setQuotas] = useState({});
  const resetCreditAttempt = useRef(null), resetCreditFlight = useRef(null);
  const [resetCreditPending, setResetCreditPending] = useState(false);
  const [transport, setTransport] = useState('starting');
  const [attachmentPolicy, setAttachmentPolicy] = useState(null);
  const [approvalStream, setApprovalStream] = useState(null), [liveFeed, setLiveFeed] = useState('connecting');
  const [browserOwner, setBrowserOwner] = useState(null), [notice, writeNotice] = useState(''),
    { setNotice, showDeviceStatus, showChannelState } = (useRef(null).current ||= createNoticeWriter(writeNotice));
  // 「没递到」那一下要把原话放回框里的，从后端事件攒到这里，main.jsx 消费完清掉。
  const [restoredDrafts, setRestoredDrafts] = useState([]), [sessions, setSessions] = useState({});
  const lifecycle = useRef(null), activeRef = useRef(activeId);
  const { workspaces, shownWorkspaces, loaded: workspacesLoaded, relayChanged: companionRelayChanged, windowRemoved: workspaceWindowRemoved, ...workspaceActions } = useCrewWorkspaces({ api, lifecycle, agents, saveAvatar, sides: () => sideDirectory.sides });
  const refreshSideWindowsRef = useRef(null);
  if (!refreshSideWindowsRef.current) refreshSideWindowsRef.current = () => lifecycle.current?.loadSideWindows();
  const refreshSideWindows = refreshSideWindowsRef.current;
  const seatBrains = useRef(new Map());
  const approvalWrites = useRef(new Map());
  const roundWrites = useRef(new Map());
  const shellWrites = useRef(new Set());
  const avatarCache = useRef(null);
  if (!avatarCache.current) avatarCache.current = new WindowAvatarCache(setAvatars, readWindowAvatar, URL);
  // 她的资料读、存、轮询比较都挪进 crewProfile（窗口数据）；它要的串行刷新只在主 effect 里活着，晚绑一格。
  const profileRefresh = useRef(null);
  const profileHook = createCrewProfile({ client, refresh: (...args) => profileRefresh.current(...args), setNotice, disposeAvatars: () => avatarCache.current.dispose() });
  const { profile, sidebarState } = profileHook;
  useEffect(() => {
    setAgentsReady(false);
    let disposed = false, version = 0, stateRevision = 0, ownerRevision = 0, meetingRevision = 0, groupConnected = false;
    let available = client.device()?.state === 'ready', streamGeneration = 0, groupStream;
    const pending = new Map(), timers = new Set();
    let knownIds = new Set();
    const hooks = {}, live = createCrewLive({ client, connection, subscribeSSE, setRooms, setLiveFeed, setApprovalStream, showChannelState, setAgents, setSessions, setRestoredDrafts,
      activeId: () => activeRef.current, isAvailable: () => available,
      bumpVersion: () => { version++; }, bumpState: () => { stateRevision++; }, roundWrites, hooks });
    // Serialize each resource and queue a fresh read if an event arrives during a read.
    const refresh = (key, loader, apply, onError) => {
      if (disposed || !available) return Promise.resolve();
      key = client.key('refresh', key);
      if (pending.has(key)) { pending.get(key).again = true; return pending.get(key).promise; }
      const job = { again: false, promise: null }; pending.set(key, job);
      job.promise = (async () => {
        do {
          job.again = false; const started = version, sampledAt = live.mark();
          try { const result = await loader(); if (!disposed && available && pending.get(key) === job) { if (started === version) apply(result, sampledAt); else job.again = true; } }
          catch (error) { if (!disposed && available && started === version) { setNotice(error.message); onError?.(); } }
        } while (!disposed && available && pending.get(key) === job && job.again);
      })().finally(() => { if (pending.get(key) === job) pending.delete(key); });
      return job.promise;
    };
    const roomReads = createCrewRoomReaders(client, () => available, (kind, id, data) => live.update(id, room => {
      if (kind === 'todo') return roomEvent(room, { ...data, type: 'todo', reminded: Boolean(data.lastReminderAt) });
      if (kind === 'background-tasks') return roomEvent(room, { ...data, type: 'background-task', action: 'snapshot' });
      return { ...room, rounds: data.rounds };
    }), (kind, id, error) => {
      if (kind === 'round-check') { setNotice(error.message); loadRounds(id); return; }
      live.update(id, room => {
        if (kind === 'todo') return room.todo ? { ...room, todo: { ...room.todo, unavailable: true } } : room;
        if (kind === 'background-tasks') return { ...room, backgroundTasks: { ...room.backgroundTasks, unavailable: true } };
        return { ...room, rounds: [] };
      });
    });
    const loadTodo = id => roomReads.read('todo', id), loadBackgroundTasks = id => roomReads.read('background-tasks', id);
    const seatReads = createSeatReads({ api, refresh, memory: seatBrains.current, known: id => knownIds.has(id), apply: (id, seat) => {
      setAgents(current => current[id] ? { ...current, [id]: seatAgent(current[id], seat) } : current);
      live.update(id, room => roomEvent(room, { ...seat, type: 'settings' }));
    } });
    const withQueue = (id, room) => live.queues.has(id) ? roomEvent(room, live.queues.get(id)) : room;
    const readInterjections = async (id, ids) => {
      const generation = streamGeneration, revision = client.revision();
      try {
        const data = await api(`/api/agent/${encodeURIComponent(id)}/history?limit=200`);
        if (disposed || !available || generation !== streamGeneration || revision !== client.revision()) return;
        const rows = new Map(historyMessages(data.messages, id).map(({ clientMessageId, interjection, executionTurnId }) => [clientMessageId, { interjection, executionTurnId }]));
        live.update(id, room => withQueue(id, { ...room, messages: room.messages.map(message => ids.has(message.clientMessageId)
          ? { ...message, interjection: undefined, ...rows.get(message.clientMessageId) } : message) }));
      } catch {
        // The queue disappearance already cleared pending; a failed read must not revive it.
      }
    };
    const loadRounds = id => id === activeRef.current ? roomReads.read('rounds', id, heldRef.current.get(id)?.rows || []) : undefined;
    const loadHistory = id => {
      return refresh(`history:${id}`, async () => {
        return { data: await api(`/api/agent/${encodeURIComponent(id)}/history?limit=200`) };   // 最近一页的请求串一个字不改
      }, ({ data }, sampledAt) => {
        live.update(id, room => {
          // 往前翻出的几页在刷新里活下来；刷新并完照同一个上限裁，要保的由组件经 noteKeep 报上来
          const held = mergeLatest(heldRef.current.get(id) || emptyHeld(), data.messages, data.older, rowIdOf, new Set(keepRef.current.get(id) ?? []));
          heldRef.current.set(id, held);
          const messages = reconcileHistory(held.rows, room.messages, id, sampledAt)
            .filter(message => message.savedKey || !room.roundUnrecorded?.has(message.id));
          const lostActive = room.active && !messages.some(message => message.id === room.active);
          return withQueue(id, { ...room, messages, roundUnrecorded: null, ...(lostActive ? { active: null, activity: null, pendingSend: null } : {}), paging: pagingOf(held) });
        });
        loadRounds(id);
      });
    };
    const removeRounds = (id, messageIds, removal) => {
      roomReads.invalidateRounds(id);
      version++; stateRevision++;
      const ids = new Set(messageIds), held = heldRef.current.get(id);
      if (held) {
        const saved = removal && historyMessages(held.rows, id);
        heldRef.current.set(id, { ...held, rows: held.rows.filter((row, index) => !ids.has(row.id)
          || (removal && !roundMessageMatches(saved[index], removal.messages))), epoch: held.epoch + 1 });
      }
      live.update(id, room => removeRoundMessages(room, messageIds, false, removal));
      if (id === activeRef.current) { loadHistory(id); loadRounds(id); } else live.defer('rounds', id);
    };
    // 往前读一页：单聊按窗口 id、群一个。older 是 null 不动、正在读不重发、失败走 markFailed 由顶上那行重试。
    // 这一路不裁（刚拼上的那页就是最老那段，当场裁会把刚读的裁掉、同一页反复读）；裁只在刷新那一路。
    const readOlder = id => {
      const held = heldRef.current.get(id);
      if (!held || held.older == null || held.reading) return;
      heldRef.current.set(id, markReading(held));
      live.update(id, room => ({ ...room, paging: pagingOf(heldRef.current.get(id)) }));
      const epoch = held.epoch;
      const seamId = held.rows.length ? rowIdOf(held.rows[0]) : null;   // 接缝：这页回来必须正好接在此刻拿着的最老那条之前
      // 回包认不认（成功失败同一把尺）：断线/失效/追话换代/拿着的串整换过一代（epoch，⛔ 迟到的页拼进新串出缺口）⇒ 只放「正在读」，不并、不记失败。
      // 「正在读」只在在飞这页落地时放（成/败/失效都走 release）；刷新不放——所以每个出口都必须放，不然永远卡在「正在读」。
      const stale = () => {
        const current = heldRef.current.get(id);
        return disposed || !available || !current || current.epoch !== epoch;
      };
      const release = () => {
        const current = heldRef.current.get(id);
        if (current?.reading) { heldRef.current.set(id, { ...current, reading: false }); live.update(id, room => ({ ...room, paging: pagingOf(heldRef.current.get(id)) })); }
      };
      api(`/api/agent/${encodeURIComponent(id)}/history?limit=200&before=${encodeURIComponent(held.older)}`).then(data => {
        if (stale()) { release(); return; }
        const current = heldRef.current.get(id);
        // 在飞时最老那段被裁走 / 串被整换 ⇒ 这页接不上了：扔掉、放「正在读」，⛔ 拼上造缺口、⛔ 补读中间那段
        if (!current.rows.length || rowIdOf(current.rows[0]) !== seamId) { release(); return; }
        heldRef.current.set(id, prependPage(current, data, rowIdOf));
        live.update(id, room => ({ ...room, messages: reconcileHistory(heldRef.current.get(id).rows, room.messages, id), paging: pagingOf(heldRef.current.get(id)) }));
        loadRounds(id);
      }, () => {
        if (stale()) { release(); return; }
        heldRef.current.set(id, markFailed(heldRef.current.get(id)));
        live.update(id, room => ({ ...room, paging: pagingOf(heldRef.current.get(id)) }));
      });
    };
    const readOlderGroup = () => {
      const held = groupHeldRef.current;
      if (held.older == null || held.reading) return;
      groupHeldRef.current = markReading(held);
      setGroupPaging(pagingOf(groupHeldRef.current));
      const epoch = held.epoch;   // 在飞时拿着的串整换过一代 ⇒ 迟到的页不拼回去（⛔ 缺口），只放「正在读」（单聊同一把尺）
      const seamId = held.rows.length ? rowIdOf(held.rows[0]) : null;   // 接缝：整串换、最老那段被刷新裁走，都接不上 ⇒ 扔
      const staleGroup = () => disposed || !available || groupHeldRef.current.epoch !== epoch;
      const releaseGroup = () => { if (groupHeldRef.current.reading) { groupHeldRef.current = { ...groupHeldRef.current, reading: false }; setGroupPaging(pagingOf(groupHeldRef.current)); } };
      api(`/api/group/history?limit=200&before=${encodeURIComponent(held.older)}`).then(data => {
        if (staleGroup()) { releaseGroup(); return; }
        if (!groupHeldRef.current.rows.length || rowIdOf(groupHeldRef.current.rows[0]) !== seamId) { releaseGroup(); return; }
        groupHeldRef.current = prependPage(groupHeldRef.current, data, rowIdOf);
        applyGroupHeld();
      }, () => {
        if (staleGroup()) { releaseGroup(); return; }
        groupHeldRef.current = markFailed(groupHeldRef.current);
        setGroupPaging(pagingOf(groupHeldRef.current));
      });
    };
    const loadGroup = () => refresh('group', () => api('/api/group/history?limit=200'), data => {
      // 群每次刷新只回最近 200 条，往前翻出的页在这并回去；并完照同一个上限裁
      groupHeldRef.current = mergeLatest(groupHeldRef.current, data.messages, data.older, rowIdOf, new Set(groupKeepRef.current));
      applyGroupHeld();
    });
    const readOrders = async route => {
      const sequence = ++orderSequence.current;
      return { data: await api(route), sequence };
    };
    const loadOrders = () => refresh('orders', () => readOrders('/api/orders?open=1&brief=1'), ({ data, sequence }) => {
      setOrderCollection(current => applyOrderList(current, Array.isArray(data) ? data : [], sequence));
    });
    const loadOrder = id => refresh(`order:${id}`, () => readOrders(`/api/orders?ids=${encodeURIComponent(id)}&brief=1`), ({ data, sequence }) => {
      setOrderCollection(current => applyOrderRead(current, id, Array.isArray(data) ? data : [], sequence));
    });
    const loadProviders = () => {
      if (!available || client.device()?.enabled === false || !canLogin(client.device())) return;
      const revision = client.revision();
      if (providerRead.current?.client !== client || providerRead.current.revision !== revision) {
        providerRead.current = { client, revision, promise: Promise.resolve().then(() => api('/api/login/providers')).then(data => Array.isArray(data.providers) ? data.providers : []).catch(() => []) };
      }
      return refresh('login-providers', () => providerRead.current.promise, providers => setProviderLabels({ client, revision, providers }));
    };
    const loadSessions = id => refresh(`sessions:${id}`, () => api(`/api/agents/${encodeURIComponent(id)}/sessions`), data => setSessions(current => ({ ...current, [id]: data })));
    const loadSideWindows = () => refresh('side-windows', async () => {
      try {
        const data = await api('/api/side-windows');
        if (!Array.isArray(data.sides) || !Array.isArray(data.workspaces)) return null;
        return data;
      } catch { return null; }
    }, data => {
      setSideWindows(data?.sides || null);
      setSideWindowQueued(data?.queued || null);
      setSideWindowWorkspaces(data?.workspaces || null);
    });
    const loadWorkspaces = () => refresh('workspaces', () => api('/api/workspaces'), data => workspacesLoaded(data.workspaces));
    profileRefresh.current = refresh;
    const loadAvatars = updates => avatarCache.current.refresh(updates).catch(error => { if (!disposed && error.name !== 'AbortError') setNotice(error.message); }),
      historyRefresh = createCrewHistoryRefresh({ timers, load: loadHistory, waitRounds: (id, settled) => roomReads.waitForHistory(id, settled) });
    const loadAllSeats = () => { seatReads.everyNext(); loadStatus(); };
    const loadStatus = createCrewStatus({ api, refresh, revision: () => stateRevision, live,
      readSides: loadSideWindows,
      activeId: () => activeRef.current, loadProfile: profileHook.loadProfile, avatars: avatarCache.current, loadAvatars, seatReads, seatKey: client.key('seat'),
      setKnown: ids => { knownIds = ids; }, setAgents, setAgentsReady, setTransport, setQuotas });
    const loadMeetingRequest = id => refresh(`meeting-request:${id}`, async () => {
      const revision = meetingRevision;
      const { request } = await api(`/api/meeting-requests/${encodeURIComponent(id)}`);
      if (!validMeetingRequest(request) || request.id !== id) throw new Error('会议申请结果暂时无法读取，请稍后重试。');
      return { request, revision };
    }, ({ request, revision }) => {
      if (!groupConnected) return;
      if (revision !== meetingRevision) {
        if (!['approved', 'rejected'].includes(meetingCache.current.get(id)?.status)) loadMeetingRequest(id);
        return;
      }
      applyMeeting(request);
    });
    const loadMeetingRequests = () => refresh('meeting-requests', async () => {
      const revision = meetingRevision;
      // Pending requests and recent outcomes come from the same server-owned table.
      const [pending, resolved] = await Promise.all([api('/api/meeting-requests'), api('/api/meeting-requests/resolved')]);
      if (!Array.isArray(pending.requests) || pending.requests.some(request => !validMeetingRequest(request) || request.status !== 'pending') || !Array.isArray(resolved.requests) || resolved.requests.some(request => !validMeetingRequest(request) || request.status === 'pending')) throw new Error('会议申请列表暂时无法读取，请稍后重试。');
      return { requests: pending.requests, resolved: resolved.requests, revision };
    }, ({ requests, resolved, revision }) => {
      if (!groupConnected) return;
      if (revision !== meetingRevision) { loadMeetingRequests(); return; }
      const ids = new Set([...requests, ...resolved].map(request => request.id));
      for (const [id, request] of meetingCache.current) {
        if (request.status === 'pending' && !ids.has(id)) meetingCache.current.set(id, { ...request, status: 'resolved' });
      }
      resolved.forEach(applyMeeting); requests.forEach(applyMeeting);
      // A long disconnect may outlast the recent-results page. Repair every
      // previously known missing request by id instead of guessing its outcome.
      for (const [id, request] of meetingCache.current) if (request.status === 'resolved') loadMeetingRequest(id);
      publishMeetings(); setMeetingReady(true);
    });
    const loadBrowserOwner = () => refresh('browser-owner', async () => {
      const revision = ownerRevision;
      return { data: await api('/api/browser/owner'), revision };
    }, ({ data, revision }) => {
      if (groupConnected && revision === ownerRevision) setBrowserOwner(data);
    });
    const startGroup = () => {
      const streamVersion = streamGeneration;
      groupStream = subscribeSSE({ route: '/api/group/events', getConnection: connection, fetchImpl: client.fetch,
      onState: (state, detail) => { if (disposed || !available || streamVersion !== streamGeneration) return; groupConnected = state === 'connected'; setProjectsReady(groupConnected); setMeetingUpdates(value => ({ ...value, connection: value.connection + 1 })); setProjectRevision(value => value + 1); meetingRevision++; setMeetingReady(false); ownerRevision++; setBrowserOwner(null); if (groupConnected) { loadMeetingRequests(); loadBrowserOwner(); loadGroup(); loadOrders(); loadStatus(); loadWorkspaces(); } else { setAgentsReady(false); setTransport('reconnecting'); } showChannelState('group', groupConnected, detail); },
      onEvent: event => { if (disposed || !available || streamVersion !== streamGeneration) return; if (event.type === 'project_documents_changed' && groupConnected) setProjectRevision(value => value + 1); if (event.type === 'meeting_update' && groupConnected && typeof event.id === 'string') setMeetingUpdates(value => ({ ...value, ids: { ...value.ids, [event.id]: (value.ids[event.id] || 0) + 1 } })); if (event.type === 'meeting_request' && groupConnected) { meetingRevision++; if (!applyMeeting(event.request)) { setMeetingReady(false); loadMeetingRequests(); } } if (event.type === 'browser_owner' && groupConnected) { ownerRevision++; setBrowserOwner({ available: true, owner: event.agent, displayName: event.displayName, releasePending: false }); } if (event.type === 'order_card' || event.type === 'order_update') loadOrder(event.order_id); if (event.type === 'message' || event.type === 'order_card') loadGroup(); },
    });
    };
    Object.assign(hooks, { roomReads, loadHistory, loadRounds, loadTodo, loadBackgroundTasks, loadSessions, readInterjections, delayedHistory: historyRefresh.delay, loadStatus, loadWorkspaces, removeRounds,
      mergeQuota: event => setQuotas(current => mergeQuota(current, event)), companionRelay: companionRelayChanged });
    const unsubscribe = client.subscribe(status => {
      if (disposed) return;
      available = false;
      live.stop();
      if (status?.state !== 'connecting') {
        for (const id of [...live.roundStreams.keys()]) live.clearRoundStream(id);
        streamGeneration++;
        groupStream?.close(); groupStream = null;
      }
      pending.clear(); live.queues.clear();
      historyRefresh.clear();
      setAgentsReady(false); setTransport(status?.state || 'offline');
      roomReads.reset();
      groupConnected = false; setProjectsReady(false); setProjectRevision(value => value + 1);
      setApprovalStream(null);
      ownerRevision++; setBrowserOwner(null);
      meetingRevision++; setMeetingReady(false);
      version++; stateRevision++; avatarCache.current.invalidate();
      for (const id of knownIds) live.update(id, room => ({ ...room, context: null, approvalsReady: false }));
      showDeviceStatus(status?.detail);
      available = status?.state === 'ready';
      if (available) { loadProviders(); startGroup(); live.start(); loadStatus(); loadWorkspaces(); loadGroup(); loadOrders(); }
    });
    setTransport(client.device()?.state || 'offline');
    if (available) { loadProviders(); startGroup(); live.start(); loadStatus(); loadWorkspaces(); }
    const poll = setInterval(() => { loadStatus(); loadWorkspaces(); if (groupConnected) { if (!meetingReady.current) loadMeetingRequests(); else for (const [id, request] of meetingCache.current) if (request.status === 'resolved') loadMeetingRequest(id); } }, 5000);
    const noteKeep = (id, ids) => { keepRef.current.set(id, ids); }, noteKeepGroup = ids => { groupKeepRef.current = ids; };
    lifecycle.current = { readOlder, readOlderGroup, noteKeep, noteKeepGroup, loadMeetingRequests,
      activate: id => live.activate(id), room: live.room, withVisible: live.withVisible, roomWrite: (id, fn) => live.write(id, fn, true),
      todoRevision: id => roomReads.revision('todo', id),
      backgroundRevision: id => roomReads.revision('background-tasks', id),
      checkRound: (id, messageId) => roomReads.checkRound(id, messageId),
      sessionChanged(id, revision, tasksRevision) {
        roomReads.resetRounds(id);
        if (revision === roomReads.revision('todo', id)) live.update(id, room => ({ ...room, todo: null }));
        if (tasksRevision === roomReads.revision('background-tasks', id)) live.update(id, room => ({ ...room, backgroundTasks: null, backgroundEpoch: (room.backgroundEpoch || 0) + 1 }));
        loadTodo(id); loadBackgroundTasks(id); loadHistory(id);
      },
      resolveMeeting(request) { meetingRevision++; if (!applyMeeting(request)) { setMeetingReady(false); loadMeetingRequests(); } },
      staleMeeting(id) {
        meetingRevision++;
        const request = meetingCache.current.get(id);
        if (request?.status === 'pending') { meetingCache.current.set(id, { ...request, status: 'resolved' }); publishMeetings(); }
        loadMeetingRequest(id);
      },
      loadHistory, loadRounds, removeRounds, roundStream: id => live.roundStreams.get(id), loadGroup, loadSessions, loadStatus, loadAllSeats, loadWorkspaces, loadSideWindows, loadOrders,
      resolveApproval(id, requestId, decision) {
        if (!knownIds.has(id) || disposed) return;
        stateRevision++;
        live.update(id, room => {
          // A cancellation observed while POST was in flight is authoritative.
          if (room.approvals?.[requestId]?.decision && room.approvals[requestId].decision !== 'resolved') return room;
          return approvalEvent(room, { type: 'approval:resolved', requestId, decision });
        });
        loadStatus();
      },
      identityChanged() { version++; stateRevision++; loadAllSeats(); loadWorkspaces(); },
      removed(id) {
        knownIds.delete(id); live.forget(id); live.prune(knownIds); roomReads.remove(id);
        version++; stateRevision++;
        setAgents(current => Object.fromEntries(Object.entries(current).filter(([key]) => key !== id)));
        setSessions(current => Object.fromEntries(Object.entries(current).filter(([key]) => key !== id)));
        workspaceWindowRemoved(id);
        avatarCache.current.sync([...avatarCache.current.allowed].filter(key => key !== id));
        loadStatus(); loadWorkspaces();
      },
    };
    return () => {
      setApprovalStream(null); setBrowserOwner(null); setMeetingReady(false);
      for (const id of [...live.roundStreams.keys()]) live.clearRoundStream(id);
      disposed = true; live.clear(); roomReads.dispose(); version++; clearInterval(poll);
      historyRefresh.clear(); unsubscribe(); groupStream?.close();
      profileRefresh.current = null;
      lifecycle.current = null; };
  }, [client]);
  useEffect(() => { activeRef.current = activeId; lifecycle.current?.activate(activeId); }, [client, activeId]);
  useEffect(() => {
    if (transport !== 'ready') return;
    const reader = createAttachmentPolicyReader(client, readAttachmentLimits);
    reader.subscribe(value => { if (value) setAttachmentPolicy(value); }); reader.read();
    return reader.dispose;
  }, [client, transport]);
  function answerMeeting(id, { decision, topic, members, reason } = {}) {
    const key = client.key('meeting', id);
    if (meetingWrites.current.has(key)) return meetingWrites.current.get(key);
    if (!['approve', 'reject'].includes(decision)) return Promise.reject(new Error('未知的会议审批动作。'));
    if (!meetingReady.current || meetingCache.current.get(id)?.status !== 'pending') return Promise.reject(new Error('正在确认申请状态，请稍后重试。'));
    const body = decision === 'approve' ? { ...(topic !== undefined ? { topic } : {}), ...(members !== undefined ? { members } : {}) } : { ...(reason !== undefined ? { reason } : {}) };
    const job = (async () => {
      try {
        const result = await api(`/api/meeting-requests/${encodeURIComponent(id)}/${decision}`, { method: 'POST', body });
        if (!validMeetingRequest(result.request) || result.request.id !== id || result.request.status !== (decision === 'approve' ? 'approved' : 'rejected')) throw new Error('审批结果尚未确认，请刷新后重试。');
        lifecycle.current?.resolveMeeting(result.request);
        return result;
      } catch (error) {
        if (error.code === 'meeting_request_not_pending' || error.code === 'meeting_request_not_found') lifecycle.current?.staleMeeting(id);
        else lifecycle.current?.loadMeetingRequests();
        throw error;
      }
    })().finally(() => meetingWrites.current.delete(key));
    meetingWrites.current.set(key, job); return job;
  }
  function answerApproval(id, requestId, decision) {
    if (!['allow', 'deny', 'allow_session'].includes(decision)) return Promise.reject(new Error('Invalid approval decision.'));
    const key = client.key('approval', id, requestId);
    if (approvalWrites.current.has(key)) return approvalWrites.current.get(key);
    const request = (async () => {
      try {
        const result = await api(`/api/agent/${encodeURIComponent(id)}/approval/${encodeURIComponent(requestId)}`, { method: 'POST', body: { decision } });
        if (!result.ok) throw new Error(result.reason || 'Approval was not accepted.');
        lifecycle.current?.resolveApproval(id, requestId, result.decision);
        return result;
      } catch (error) {
        if ([404, 409].includes(error.status)) lifecycle.current?.resolveApproval(id, requestId, 'resolved');
        else lifecycle.current?.loadStatus();
        throw error;
      } finally { approvalWrites.current.delete(key); }
    })();
    approvalWrites.current.set(key, request);
    return request;
  }
  async function send(id, message, attachments = [], group = false) {
    const attemptId = group ? null : crypto.randomUUID();
    if (attemptId) {
      const localAttachments = attachments.map(({ id: attachmentId, file }) => ({
        id: attachmentId, file, name: file.name, type: attachmentType(file), size: file.size,
      }));
      roomWrite(id, room => {
        const login = agents[id]?.login;
        const next = login?.needed ? room : beginPendingSend(room, attemptId, Date.now());
        return { ...next, messages: [...next.messages, {
          id: attemptId, role: 'user', name: 'You', text: message,
          date: new Date().toISOString(), phase: 'done', optimistic: true,
          clientMessageId: attemptId,
          loginHeld: login?.needed ? login.since || true : undefined,
          attachments: localAttachments,
        }] };
      });
    }
    try {
      const files = [];
      for (const attachment of attachments) files.push(await encodeAttachment(attachment));
      const sent = await api(group ? '/api/group/chat' : `/api/agent/${encodeURIComponent(id)}/chat`, { method: 'POST', body: { message, ...(attemptId ? { clientMessageId: attemptId } : {}), ...(files.length ? { attachments: files } : {}) } });
      const inbox = !group && typeof sent?.inbox === 'string' ? sent.inbox : id;
      if (inbox !== id) roomWrite(id, room => { const next = clearPendingSend(room, attemptId); return { ...next, messages: next.messages.filter(item => item.id !== attemptId) }; });
      if (group) lifecycle.current?.loadGroup(); else lifecycle.current?.loadHistory(inbox);
      return true;
    } catch (error) {
      const reason = resumeSideWindowError(error);
      setNotice(reason);
      if (attemptId) roomWrite(id, room => {
        const next = clearPendingSend(room, attemptId);
        return { ...next, messages: next.messages.map(item => item.id === attemptId
          ? { ...item, optimistic: false, localOnly: true, sendFailed: reason, queueAhead: undefined, loginHeld: undefined }
          : item) };
      });
      return false;
    }
  }
  function changeRound(id, action, messageId) {
    return changeCrewRound({ client, writes: roundWrites.current, lifecycle, rooms, roomWrite, setNotice, setRestoredDrafts }, id, action, messageId);
  }
  async function listCommands(id) {
    return api(`/api/agent/${encodeURIComponent(id)}/commands`, { cache: 'no-store' });
  }
  async function sendCommand(id, command) {
    const attemptId = crypto.randomUUID();
    roomWrite(id, room => ({ ...room, messages: [...room.messages, {
      id: attemptId, role: 'user', name: 'You', text: command,
      command: commandNameOf(command),
      date: new Date().toISOString(), phase: 'done', optimistic: true,
      clientMessageId: attemptId,
      attachments: [],
    }] }));
    try {
      await api(`/api/agent/${encodeURIComponent(id)}/command`, { method: 'POST', body: { command, clientMessageId: attemptId } });
      lifecycle.current?.loadHistory(id);
      return { ok: true };
    } catch (error) {
      // Rejected commands persist nothing: pull the optimistic row back out and hand
      // the reason to the composer, which keeps the draft and says it in her words.
      roomWrite(id, room => ({ ...room, messages: room.messages.filter(item => item.id !== attemptId) }));
      return { ok: false, status: error.status, error: error.message };
    }
  }
  async function sendShell(id, command) {
    if (!client.device()?.capabilities?.includes('agent-shell')) return { ok: false, error: "this device's backend can't run ! commands yet" };
    const key = client.key('shell', id);
    if (shellWrites.current.has(key)) return { ok: false, error: 'one ! command at a time' };
    shellWrites.current.add(key);
    try {
      const result = await api(`/api/agent/${encodeURIComponent(id)}/shell`, { method: 'POST', body: { command } });
      lifecycle.current?.loadStatus();
      return result;
    } catch (error) {
      return { ok: false, error: error.code === 'shell_active' ? 'one ! command at a time' : error.message };
    } finally { shellWrites.current.delete(key); }
  }
  async function abortShell(id) {
    try {
      const result = await api(`/api/agent/${encodeURIComponent(id)}/shell/abort`, { method: 'POST' });
      lifecycle.current?.loadStatus();
      return result;
    } catch (error) {
      lifecycle.current?.loadStatus();
      return { ok: false, error: error.message };
    }
  }
  async function abort(id) {
    try {
      const result = await api(`/api/agent/${encodeURIComponent(id)}/abort`, { method: 'POST' });
      setNotice(result.ok ? 'Interruption requested.' : result.reason === 'idle' ? 'This room is already idle.' : result.reason || 'Interruption was not accepted.');
    } catch (error) { setNotice(error.message); }
  }
  const changeSession = (id, localSessionId, how) => changeCrewSession({ client, sessionSubmit, lifecycle, roomWrite, setNotice }, id, localSessionId, how);
  // 房间的写入统一走 store；总通道还没建起来之前（effect 还没跑）退回原来的 state，保证乐观行先看得见。
  const roomWrite = (id, fn) => (lifecycle.current ? lifecycle.current.roomWrite(id, fn)
    : setRooms(current => ({ ...current, [id]: fn(current[id] || emptyRoom(id)) })));
  function resetCreditTarget(card) { return resetCreditAttempt.current?.card || card; }
  function consumeResetCredit(card) {
    if (resetCreditFlight.current) return resetCreditFlight.current;
    if (!resetCreditAttempt.current) resetCreditAttempt.current = { card, body: { creditId: card.id, idempotencyKey: crypto.randomUUID() } };
    const { body } = resetCreditAttempt.current;
    setResetCreditPending(true);
    const request = (async () => {
      try {
        const result = await api('/api/quota/codex/reset-credit', { method: 'POST', body });
        if (!result || !Object.hasOwn(resetCreditOutcomes, result.outcome) || !Object.hasOwn(result, 'quota')) {
          throw Object.assign(new Error('Invalid reset credit response'), { code: 'codex_response_invalid' });
        }
        if (result.quota) setQuotas(current => mergeQuota(current, result.quota));
        resetCreditAttempt.current = null;
        return result;
      } catch (error) {
        if (!resetCreditFailure(error).retry) resetCreditAttempt.current = null;
        throw error;
      }
    })().finally(() => { resetCreditFlight.current = null; setResetCreditPending(false); });
    resetCreditFlight.current = request;
    return request;
  }
  async function saveSettings(id, settings) {
    const result = await api(`/api/agents/${encodeURIComponent(id)}/settings`, { method: 'PATCH', body: settings }), saved = pickWindowSettings(result);
    lifecycle.current?.identityChanged();
    setAgents(current => current[id] ? { ...current, [id]: { ...current[id], ...saved } } : current);
    roomWrite(id, room => roomEvent(room, { type: 'settings', ...saved }));
    return result;
  }
  function readTelegram(id) {
    return api(`/api/agents/${encodeURIComponent(id)}/telegram`, { cache: 'no-store' });
  }
  function connectTelegram(id, token) {
    return api(`/api/agents/${encodeURIComponent(id)}/telegram`, { method: 'POST', body: { token } });
  }
  function disconnectTelegram(id) {
    return api(`/api/agents/${encodeURIComponent(id)}/telegram`, { method: 'DELETE' });
  }
  async function saveName(id, name) {
    await renameWindow(client, id, name);
    lifecycle.current?.identityChanged();
  }
  async function saveAvatar(id, blob) {
    await saveWindowAvatar(client, id, blob);
    await Promise.all([...new Set([id, ...(windowWorkspace(workspaces, sideDirectory.sides, id)?.windows || [])])].filter(windowId => agents[windowId]?.transport === 'local').map(windowId => avatarCache.current.load(windowId, true)));
    lifecycle.current?.identityChanged();
  }
  async function archive(id) {
    const result = await archiveWindow(client, id);
    lifecycle.current?.removed(id);
    setNotice(`已归档：${result.path}`);
    return result;
  }
  async function resumeSideWindow(id) {
    const result = await api(`/api/side-windows/${encodeURIComponent(id)}/resume`, { method: 'POST' });
    sideDirectory.directory.resumed(id);
    await Promise.all([lifecycle.current?.loadSideWindows(), lifecycle.current?.loadStatus(), lifecycle.current?.loadWorkspaces()]);
    return result;
  }
  async function requestMeeting({ topic, members }) {
    const { meeting } = await api('/api/meetings', { method: 'POST', body: { topic, initiator: 'human', members } });
    return meeting;
  }
  // 「拿着的消息」：每个窗口一份 held（原始行），工单群一份。行 id 是认同一条的唯一依据；
  // 老回包/假口子没带 id 的行 ⇒ 这串不翻页（mergeLatest 里退化回整串替换）。
  const heldRef = useRef(new Map()), groupHeldRef = useRef(emptyHeld());
  // 刷新裁剪保住桌面和手机报上的行 id：记着位置的那条和屏幕上露着的行。
  const keepRef = useRef(new Map()), groupKeepRef = useRef([]);
  const [groupPaging, setGroupPaging] = useState(() => ({ older: null, reading: false, failed: false, unsupported: false }));
  const pagingOf = held => ({ older: held.older, reading: held.reading, failed: held.failed, unsupported: held.unsupported, epoch: held.epoch });
  const rowIdOf = row => row?.id;
  const applyGroupHeld = () => {
    const held = groupHeldRef.current;
    setGroup(groupRowMessages(held.rows));
    setGroupPaging(pagingOf(held));
  };
  const [meetingUpdates, setMeetingUpdates] = useState({ connection: 0, ids: {} }), sessionSubmit = useSubmitEach();
  useEffect(() => { avatarCache.current.setDefaults(workspaces, agents, sideWindows); }, [workspaces, agents, sideWindows]);
  const crewRooms = lifecycle.current?.withVisible(rooms, activeId) || rooms;
  const sideDirectory = useSideDirectory(client, { defaults: sideWindows, agents, avatars, workspaces, activeId, mentions: { group, orders: orderCollection.items, room: crewRooms[activeId], meetingRequests } });
  return { providers: providerLabels?.client === client && providerLabels.revision === client.revision() ? providerLabels.providers : [], attachmentLimits: attachmentPolicy?.client === client ? attachmentPolicy.limits : null, ...workspaceActions, requestMeeting, meetingUpdates, projectRevision, projectsReady, loadAttachment: client.readAttachment, meetingRequests, meetingRequestsReady, answerMeeting, agents: sideDirectory.agents, agentsReady, workspaces: shownWorkspaces, sideWindows: sideDirectory.sides, sideDirectory: sideDirectory.directory, sideWindowQueued, sideWindowWorkspaces, resumeSideWindow, avatars: sideDirectory.avatars, rooms: crewRooms, liveFeed, group, profile, browserOwner, approvalStream, answerApproval, saveSettings, readTelegram, connectTelegram, disconnectTelegram, saveName, saveAvatar, archive,
    sidebarProfile: sidebarState?.synced === false ? sidebarState.profile : profile, profileSynced: sidebarState?.synced, profileSyncError: sidebarState?.error,
    saveSidebarName: profileHook.saveSidebarName,
    saveSidebarAvatar: profileHook.saveSidebarAvatar,
    setProfileSync: profileHook.setProfileSync,
    saveProfileName: profileHook.saveProfileName,
    saveProfileAvatar: profileHook.saveProfileAvatar, restoredDrafts, clearRestoredDrafts: () => setRestoredDrafts([]), orders: orderCollection.items, orderRows: orderCollection.latest, orderSequences: orderCollection.itemSequences, ordersReady: orderCollection.listSequence > 0, quotas, consumeResetCredit, resetCreditTarget, resetCreditPending, transport, notice, setNotice, sessions, send, changeRound, sendCommand, listCommands, sendShell, abortShell, abort, changeSession,
    api, loadSessions: id => lifecycle.current?.loadSessions(id), refreshOrders: () => lifecycle.current?.loadOrders(),
    readOlder: id => lifecycle.current?.readOlder(id), readOlderGroup: () => lifecycle.current?.readOlderGroup(), noteKeep: (id, ids) => lifecycle.current?.noteKeep(id, ids), noteKeepGroup: ids => lifecycle.current?.noteKeepGroup(ids), groupPaging,
    refreshSideWindows,
    refreshCrew: () => { lifecycle.current?.loadAllSeats(); lifecycle.current?.loadWorkspaces(); } };
}
