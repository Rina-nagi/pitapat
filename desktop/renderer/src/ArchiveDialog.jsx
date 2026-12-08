import { ErrorState, LoadingState } from './StatusMessage.jsx';
import React from 'react';
import ConfirmDialog from './ConfirmDialog.jsx';

export default function ArchiveDialog({ name, onConfirm, onClose, busy, saving, error }) {
  return <ConfirmDialog title={<>归档 {name}？</>} titleId="archive-title" aria-describedby="archive-description" onCloseRequest={onClose} onConfirm={onConfirm} cancelDisabled={saving} confirmDisabled={saving || busy} confirmLabel={saving ? '正在归档…' : '确认归档'}>
    <p id="archive-description">这个窗口的所有会话和聊天记录会收进工作区的归档文件夹，窗口从列表移走</p>
    {busy && <LoadingState>等这只鼠忙完再归档</LoadingState>}
    {error && <ErrorState>{error}</ErrorState>}
  </ConfirmDialog>;
}
