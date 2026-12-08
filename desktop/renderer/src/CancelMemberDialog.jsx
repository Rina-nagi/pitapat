import React from 'react';
import ConfirmDialog from './ConfirmDialog.jsx';
import { ErrorState } from './StatusMessage.jsx';
import { useSubmit } from './useSubmit.js';
import './device-link.css';

export default function CancelMemberDialog({ bridge, device, onClose, onDone }) {
  const { pending: busy, error, run } = useSubmit({ errorText: value => value.message });
  const close = () => { if (!busy) onClose(); };
  const cancel = () => run(async () => {
    let reply;
    try { reply = await bridge.cancelMemberDevice(device.id); }
    catch { throw new Error('暂时拿不到取消关联的结果，请检查这台的后台后再试。'); }
    if (!reply?.ok) throw new Error(reply?.error?.message || '没能取消关联，原记录保留，请再试一次。');
    return reply.value;
  }, { onSuccess: onDone });
  return <ConfirmDialog title={`取消「${device.name}」的关联？`} titleId="device-link-cancel-title" className="device-link-dialog" confirmLabel={busy ? '正在取消关联…' : '取消关联这台'} confirmDisabled={busy} cancelDisabled={busy} closeLabel="保留关联" closeDisabled={busy} onCloseRequest={close} onConfirm={cancel}>
    <p>「{device.name}」不能再凭旧钥匙看主设备的群、看板和窗口，也不能凭旧钥匙继续互看。</p><p>那台电脑上的本机鼠和文件不删，其他设备照常。成功以后在清单里保留一条「已取消关联」的旧记录。</p><p className="device-link-note">要重新关联，得在主设备重出关联码。</p>{error && <ErrorState>{error}</ErrorState>}
  </ConfirmDialog>;
}
