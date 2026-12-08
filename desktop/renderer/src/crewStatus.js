import { approvalSnapshot, mergeQuota, releaseLoginHeld, roomEvent } from './roomEvents.js';

function agentRows(current, updates) {
  return Object.fromEntries(Object.entries(updates).map(([id, status]) => {
    const merged = { ...current[id], ...status, launchReady: current[id]?.launchReady ?? false };
    if (!Object.hasOwn(status, 'residence')) delete merged.residence;
    return [id, merged];
  }));
}

function statusRoom(room, status) {
  return releaseLoginHeld(roomEvent(approvalSnapshot(roomEvent(room, { type: 'state', state: status.state }), status.approvals || []), {
    ...status, type: 'status',
    context: status.context ? { tokens: status.context.tokens, window: status.context.window, sessionBytes: status.context.sessionBytes } : null,
  }), status.login, Date.now());
}

export function createCrewStatus({ api, refresh, revision, readSides, live, activeId, loadProfile,
  avatars, loadAvatars, seatReads, seatKey, setKnown, setAgents, setAgentsReady, setTransport, setQuotas }) {
  const show = ({ updates, sampledAt }) => {
    loadProfile();
    setAgents(current => agentRows(current, updates)); setAgentsReady(true); setTransport('ready');
    setQuotas(current => Object.values(updates).reduce((next, status) => mergeQuota(next, status.quota), current));
    const ids = new Set(Object.keys(updates));
    setKnown(ids); live.prune(ids, sampledAt); avatars.sync([...ids]); loadAvatars(updates);
    for (const [id, status] of Object.entries(updates)) {
      live.update(id, room => statusRoom(room, status));
    }
    if (live.needsActivation()) live.activate(activeId());
    seatReads.read(seatKey, updates, activeId());
  };
  const read = async () => {
    const started = revision(), sampledAt = live.mark();
    const [updates] = await Promise.all([api('/api/agents/status?scope=active'), readSides()]);
    const active = activeId();
    if (active && !Object.hasOwn(updates, active)) {
      try { updates[active] = await api(`/api/agents/${encodeURIComponent(active)}/status`); }
      catch (error) { if (error.status !== 404) throw error; }
    }
    return { updates, sampledAt, started };
  };
  const load = () => refresh('status', read, result => {
    if (result.started !== revision()) return load();
    show(result);
  }, () => live.statusDown());
  return load;
}
