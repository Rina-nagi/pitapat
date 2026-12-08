import React, { useEffect, useState } from 'react';
import Button from './Button.jsx';
import { ErrorState } from './StatusMessage.jsx';
import { createRetainedSelection } from './retainedSelection.js';
import { useSubmit } from './useSubmit.js';

const MOVE_REASONS = {
  not_registered: '家里还没有这台设备的那扇窗口，先把对应工作区复制到家后再重试。',
  no_workspace: '家里那扇窗口还没有工作区，先把对应工作区复制到家后再重试。',
  import_conflict: '家里已收下的原话发生变化，本机原件没有动。',
  count_changed: '本机原话有变化，没有挪开，下一次重新核对。',
  count_mismatch: '家里确认的条数对不上，本机原件没有动。',
  source_changed: '这台设备的身份发生变化，本机原件没有动。',
  invalid_export: '成员没能完整导出原话，本机原件没有动。',
  archive_not_ready: '成员的原话库还没准备好。',
  row_too_large: '一条原话超过搬迁请求上限，本机原件没有动。',
  home_unreachable: '家暂时连不上，本机原件保留着。',
  key_failed: '设备没有完成搬迁请求，本机原件保留着。',
};

function reasonText(reason) {
  return MOVE_REASONS[reason] || reason || '家暂时拒收了这扇窗口的原话。';
}

export default function DeviceArchiveMove({ bridge, deviceId, onOpenCopy }) {
  const [hub, setHub] = useState(null);
  const retrySubmit = useSubmit({ errorText: err => err?.message || '重新搬迁原话没有发起成功，请稍后再试。' });

  useEffect(() => {
    if (!bridge?.getHub) return undefined;
    const store = createRetainedSelection({
      revision: () => 0,
      initial: { data: null },
      cacheLimit: 0,
      project: state => state.data,
    });
    const unsubscribe = store.subscribe(setHub);
    store.select(deviceId, { reset: true });
    void store.run('hub-snapshot', async ({ readStep, commit }) => {
      const reply = await readStep(() => bridge.getHub());
      if (reply?.ok) commit(reply.value);
    }, { replace: true });
    const unlisten = bridge.onHubEvent?.(event => {
      if (event?.snapshot) store.update({ data: event.snapshot });
    });
    return () => {
      unlisten?.();
      unsubscribe();
      store.dispose();
    };
  }, [bridge, deviceId]);

  const entry = hub?.devices?.find(item => item.deviceId === deviceId);
  const move = entry?.archiveMove;
  const windows = Array.isArray(move?.windows) ? move.windows : [];
  if (move?.status !== 'partial' || !windows.length) return null;

  const handleRetry = () => retrySubmit.run(async () => {
    const reply = await bridge?.retryHub?.();
    if (reply && reply.ok === false) throw new Error(reply.error?.message || '重新搬迁失败。');
    if (reply?.value) setHub(reply.value);
  });

  return <section className="device-section device-archive-move" aria-labelledby={`${deviceId}-archive-move-heading`}>
    <h2 id={`${deviceId}-archive-move-heading`}>部分原话未能搬进家</h2>
    <p className="device-note">加入家时，以下窗口的原话被家拒收，本机原件仍保留着：</p>
    <ul className="device-archive-move-list">
      {windows.map(item => <li key={item.windowId}>
        <strong>{item.name || item.windowId}</strong>
        <span>{reasonText(item.reason)}</span>
      </li>)}
    </ul>
    <div className="device-backend-actions">
      {onOpenCopy && <Button variant="primary" onClick={() => onOpenCopy({ trigger: 'archive_move', retryHubOnDone: true })}>复制工作区以处理…</Button>}
      {bridge?.retryHub && <Button busy={retrySubmit.pending} disabled={retrySubmit.pending} onClick={handleRetry}>{retrySubmit.pending ? '正在重搬…' : '立即重新搬迁'}</Button>}
    </div>
    {retrySubmit.error && <ErrorState>{retrySubmit.error}</ErrorState>}
  </section>;
}
