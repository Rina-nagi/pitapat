import { ErrorState } from '../StatusMessage.jsx';
import React from 'react';
import { useSubmit } from '../useSubmit.js';
import ConfirmDialog from '../ConfirmDialog.jsx';
import { boardApiErrorMessage } from './board-api-error.js';

export default function ProjectArchiveDialog({ api, project, onClose, onSaved }) {
  const { pending: busy, error, run } = useSubmit({ errorText: failure => boardApiErrorMessage(failure, '归档失败，请再试一次。') });
  const archive = () => run(() => api(`/api/projects/${encodeURIComponent(project.id)}/archive`, { method: 'POST', body: { archived: true } }), { onSuccess: () => onSaved() });
  const close = () => { if (!busy) onClose(); };
  return <ConfirmDialog className="project-dialog" aria-label="归档项目" title={<>归档「{project.name}」？</>} onCloseRequest={close} onConfirm={archive} cancelDisabled={busy} confirmDisabled={busy} confirmLabel="归档">
    <p>归档以后它的线和单一起收起来，随时能找回来</p>
    {error && <ErrorState>{error}</ErrorState>}
  </ConfirmDialog>;
}
