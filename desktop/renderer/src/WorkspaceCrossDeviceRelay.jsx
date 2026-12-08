import React, { useEffect, useRef, useState } from 'react';
import Switch from './Switch.jsx';
import { ErrorState, LoadingState } from './StatusMessage.jsx';
import { createDeviceReadSelection } from './deviceReadSelection.js';
import { useSubmitEach } from './useSubmit.js';
import './workspace-cross-device-relay.css';

const readOnlyReason = '这台改不了，到主设备的工作区设置里改。';

export default function WorkspaceCrossDeviceRelay({ workspace, client, context, copiedNames, disabled, onSavingChange }) {
  const route = `/api/mouse-bodies/${encodeURIComponent(workspace.homeIdentity?.id || workspace.id)}/relay`;
  const [state, setState] = useState({ data: null, loading: true, readError: false, saveError: '' });
  const reader = useRef(null), copyKey = copiedNames.join('|');
  const { isPending, run } = useSubmitEach({ scope: [client, route, client.revision?.()], onPendingChange: active => { if (!active) onSavingChange?.(false); } });
  useEffect(() => {
    const own = createDeviceReadSelection(client, {
      initial: { readError: false, saveError: '' },
      project: ({ data, readKind, readError, saveError }) => ({ data, loading: readKind === 'read', readError, saveError }),
    });
    const unsubscribe = own.subscribe(setState);
    own.select(route, { reset: true }); reader.current = own;
    void own.run('read', async ({ signal, readStep, commit }) => {
      const data = await readStep(() => client.api(route, { signal }));
      commit(data, { readError: false });
    }, { replace: true, failure: () => ({ readError: true }) });
    return () => { unsubscribe(); own.dispose(); reader.current = null; };
  }, [client, route, copyKey]);
  const known = !state.readError && state.data?.available === true;
  const locked = disabled || state.loading || isPending('relay') || !known || !state.data.copied || !state.data.writable || !onSavingChange;
  const toggle = async () => {
    if (locked || !onSavingChange(true)) return;
    await run('relay', () => reader.current.run('write', async ({ signal, readStep, publish, commit }) => {
      publish({ saveError: '' });
      await readStep(() => client.api(route, { method: 'PATCH', body: { enabled: !state.data.enabled }, signal }));
      const data = await readStep(() => client.api(route, { signal }));
      commit(data, { readError: false });
    }, { replace: true, failure: () => ({ readError: true, saveError: '跨设备接力没能确认，请检查连接后重新打开设置。' }) }));
  };
  const deviceNames = new Map((context?.peers || []).filter(peer => peer.id !== 'home').map(peer => [peer.rosterDevice, peer.name]));
  if (context?.selfRosterDevice) deviceNames.set(context.selfRosterDevice, client.device?.()?.name);
  deviceNames.set(null, state.data?.writable ? client.device?.()?.name : context?.role === 'member' ? context.peers.find(peer => peer.id !== 'home')?.name : undefined);
  const activeName = state.data?.activeDeviceName || deviceNames.get(state.data?.active?.device);
  const help = !known ? context?.role === 'member' ? readOnlyReason : '' : !state.data.copied ? '要先把这个工作区复制到另一台设备，才能打开。' : state.data.enabled ? '在哪台设备上发消息，就由哪台接着聊。群消息、任务和定时唤醒也会转到那台。' : '关闭时，群消息、任务和定时唤醒只发往原来那台，其他设备只在你直接找它时回复。记忆两台共用。';
  return <div className="workspace-cross-device-relay" aria-busy={state.loading || isPending('relay')}>
    <div className="workspace-cross-device-relay-heading"><strong id="workspace-cross-device-relay-title">跨设备接力</strong><Switch aria-labelledby="workspace-cross-device-relay-title" aria-describedby={!state.loading && help ? 'workspace-cross-device-relay-help' : undefined} aria-checked={known ? state.data.enabled : undefined} aria-hidden={!known || undefined} disabled={!!locked} onClick={toggle} /></div>
    {state.loading ? <LoadingState>正在读取跨设备接力状态…</LoadingState> : <>
      {help && <p className="settings-note" id="workspace-cross-device-relay-help">{help}</p>}
      {known && state.data.enabled && <>{activeName && <p className="settings-note">当前接力设备：{activeName}</p>}<p className="settings-note">记忆两台共用。</p></>}
      {known && !state.data.writable && <p className="settings-note">{readOnlyReason}</p>}
    </>}
    {state.saveError && <ErrorState>{state.saveError}</ErrorState>}
  </div>;
}
