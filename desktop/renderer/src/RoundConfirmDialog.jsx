import React from 'react';
import ConfirmDialog from './ConfirmDialog.jsx';
import ActivityArc from './ActivityArc.jsx';
import './activity-indicator.css';
import './round-confirm.css';

export default function RoundConfirmDialog({ action, after, restoresDraft, pending, disabled, titleId, onConfirm, onClose }) {
  const retracting = action === 'retract';
  const later = after > 1;
  const confirmLabel = pending ? <><ActivityArc animated arc={false} />{retracting ? '正在撤回…' : '正在重新生成…'}</> : retracting ? '撤回' : '重新生成';
  return <ConfirmDialog className="round-confirm" title={retracting ? '撤回对话？' : '重新生成这一轮？'} titleId={titleId} aria-busy={pending || undefined} confirmLabel={confirmLabel} confirmDisabled={disabled || pending} cancelDisabled={pending} onCloseRequest={() => { if (!pending) onClose(); }} onConfirm={onConfirm}>
    {retracting
      ? <p>撤回后会删除{later ? `这一轮和后面共 ${after} 轮` : '这一轮'}的所有消息，不留任何备份。确定要撤回吗？{restoresDraft && '这句原话和附件会回到输入框。'}</p>
      : <p>{later ? `会删除这一轮和后面的对话，共 ${after} 轮。然后` : '会删除这一轮的对话，然后'}用这句原话重新回答。</p>}
  </ConfirmDialog>;
}
