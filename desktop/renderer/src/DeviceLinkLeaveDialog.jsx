import React from 'react';
import ConfirmDialog from './ConfirmDialog.jsx';
import { ErrorState } from './StatusMessage.jsx';
import { useSubmit } from './useSubmit.js';
import './device-link.css';

export default function DeviceLinkLeaveDialog({ bridge, mainName, onClose, onDone }) {
  const { pending: busy, error, run } = useSubmit({ errorText: value => value.message });
  const close = () => { if (!busy) onClose(); };
  const leave = () => run(async () => {
    let reply;
    try { reply = await bridge.leaveDeviceLink(); }
    catch { throw new Error('暂时拿不到退出结果，请检查连接状态后再试。'); }
    if (!reply?.ok) throw new Error(reply?.error?.message || '退出连接没有完成，请再试一次。');
    return reply.value;
  }, { onSuccess: onDone });
  return <ConfirmDialog title={`退出与${mainName ? `主设备「${mainName}」` : '主设备'}的连接？`} titleId="device-link-leave-title" className="device-link-dialog" confirmLabel={busy ? '正在退出…' : '退出连接并重起这台后台'} confirmDisabled={busy} cancelDisabled={busy} closeLabel="取消退出连接" closeDisabled={busy} onCloseRequest={close} onConfirm={leave}>
    <p>只清这台的关联设置，会重起这台后台，正在跑的那一轮会被掐掉。</p><p>本机的鼠、文件不删；主设备上的群和记录不搬过来，被打断的那一轮不会自动重跑。</p><p className="device-link-note">主设备上的记录不会在这里删。需要收回关联或删掉旧记录时，请到主设备「设备 → 已关联设备」处理。</p>{error && <ErrorState>{error}</ErrorState>}
  </ConfirmDialog>;
}
