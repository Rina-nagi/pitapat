import { applyAgentEvent, finishTurn } from './messages.js';
import { sessionChangeError } from './crewErrors.js';

function requestSessionChange(api, id, localSessionId, { blank, ifUnheld }) {
  const windowId = encodeURIComponent(id);
  const shown = ifUnheld ? { ifUnheld: true } : {};
  if (blank) return api(`/api/agents/${windowId}/session/rotate`, { method: 'POST', body: { force: true, ...shown } });
  if (localSessionId) return api(`/api/agents/${windowId}/session/switch`, { method: 'POST', body: { localSessionId } });
  return api(`/api/agents/${windowId}/session/new`, { method: 'POST', body: shown });
}

export async function changeCrewSession({ client, sessionSubmit, lifecycle, roomWrite, setNotice }, id, localSessionId, how = {}) {
  const { value } = await sessionSubmit.run(client.key('session', id), async () => {
    const compactionId = lifecycle.current?.room(id)?.compactionId;
    roomWrite(id, room => ({ ...room, sessionPending: true, wash: null }));
    const revision = lifecycle.current?.todoRevision(id);
    const tasksRevision = lifecycle.current?.backgroundRevision(id);
    try {
      await requestSessionChange(client.api, id, localSessionId, how);
      roomWrite(id, room => ({
        ...finishTurn(room, 'incomplete', room.compactionId === compactionId),
        ...(room.compactionId === compactionId ? { compactionId: null } : {}), context: null, activity: null,
      }));
      lifecycle.current?.sessionChanged(id, revision, tasksRevision);
      lifecycle.current?.loadSessions(id); lifecycle.current?.loadStatus();
      if (localSessionId) setNotice('已切换会话，窗口里的消息记录仍会保留。');
      return true;
    } catch (error) {
      const text = sessionChangeError(error, { localSessionId, ...how });
      setNotice(text);
      if (error?.status === 409) lifecycle.current?.loadStatus();
      roomWrite(id, room => room.wash?.phase === 'start'
        ? applyAgentEvent(room, { type: 'wash', phase: 'unknown', text }) : room);
      return false;
    } finally { roomWrite(id, room => ({ ...room, sessionPending: false })); }
  });
  return value ?? false;
}
