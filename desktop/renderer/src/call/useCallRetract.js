import { useState } from 'react';
import { useSubmitEach } from '../useSubmit.js';
import useCallRead from './useCallRead.js';

const LAST_ROUND = Number.MAX_SAFE_INTEGER;
const closedPhases = new Set(['connect', 'failed', 'dropped', 'wait', 'lost']);
const agentRoute = (agentId, tail) => `/api/agent/${encodeURIComponent(agentId)}/${tail}`;
const lastAsked = turns => turns.findLast(turn => turn.side === 'me' && turn.messageId != null)?.messageId ?? null;

const readRetractSupport = (client, agentId) => client.api(agentRoute(agentId, `rounds?from=${LAST_ROUND}&limit=1`), { cache: 'no-store' })
  .then(page => page.reason !== 'unsupported_window', () => true);

export default function useCallRetract({ client, agentId, state, phase, store, onNotice }) {
  const supported = useCallRead(client, agentId, readRetractSupport);
  const [confirm, setConfirm] = useState(null);
  const submit = useSubmitEach();
  const target = lastAsked(state.turns);
  const failed = error => onNotice(error.message);
  const press = () => submit.run('check', async () => {
    if (state.phase === 'speak' || state.running) store.send({ type: 'stop' });
    if (state.running) await client.api(agentRoute(agentId, 'abort'), { method: 'POST' });
    const { round } = await client.api(agentRoute(agentId, `rounds?messageId=${target}`), { cache: 'no-store' });
    if (!round) throw new Error('这一轮现在撤不了，等它停下再试。');
    setConfirm({ messageId: target, after: round.after });
  }, { onError: failed });
  const retract = () => submit.run('retract', async () => {
    await client.api(agentRoute(agentId, 'rounds/retract'), { method: 'POST', body: { messageId: confirm.messageId } });
    store.feed({ type: 'retracted', messageId: confirm.messageId });
    store.send({ type: 'retracted', messageId: confirm.messageId });
  }, { onSuccess: () => setConfirm(null), onError: error => { setConfirm(null); failed(error); } });
  const busy = submit.isPending('check') || submit.isPending('retract');
  return {
    shown: supported !== false,
    disabled: supported !== true || target == null || busy || closedPhases.has(phase),
    confirm, pending: submit.isPending('retract'), press, retract, cancel: () => setConfirm(null),
  };
}
