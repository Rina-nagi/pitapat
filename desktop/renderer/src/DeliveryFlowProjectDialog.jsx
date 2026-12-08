import React, { useState } from 'react';
import Button from './Button.jsx';
import Field from './Field.jsx';
import Dialog from './Dialog.jsx';
import { ErrorState } from './StatusMessage.jsx';
import { useSubmit } from './useSubmit.js';
import DeliveryFlowFields from './DeliveryFlowFields.jsx';
import DeliveryFlowLine from './DeliveryFlowLine.jsx';
import { deliveryFlowError, flowCells, flowComplete } from './deliveryFlow.js';

export default function DeliveryFlowProjectDialog({ target, data, projects, workspaces, disabled, onSave, onClose }) {
  const [project, setProject] = useState(target.project || '');
  const [draft, setDraft] = useState(() => flowCells(data.projects[project] || data.default));
  const submit = useSubmit({ errorText: deliveryFlowError });
  const close = () => { if (!submit.pending) onClose(); };
  const save = event => {
    event.preventDefault();
    if (disabled || !project || (!target.restore && !flowComplete(draft))) return;
    submit.run(() => onSave(target.restore ? { project, clear: true } : { ...draft, project }), { onSuccess: onClose });
  };
  const selectProject = event => { setProject(event.target.value); setDraft(flowCells(data.projects[event.target.value] || data.default)); };
  const title = target.restore ? '恢复跟默认？' : target.project ? '改项目的流程' : '给项目单独存一套';
  return <Dialog title={title} titleId="delivery-project-title" closeLabel="关闭项目设置" closeDisabled={submit.pending} onCloseRequest={close} onSubmit={save} className="delivery-flow-dialog"
    actions={<><Button variant="ghost" disabled={submit.pending} onClick={close}>{target.restore ? '先不恢复' : '取消'}</Button><Button type="submit" variant="primary" busy={submit.pending} disabled={disabled || !project || (!target.restore && !flowComplete(draft))}>{target.restore ? '恢复跟默认' : '为这个项目保存'}</Button></>}>
    <Field as="select" id="delivery-project" label="项目" value={project} disabled={submit.pending || !!target.project} onChange={selectProject}><option value="">请选择项目</option>{target.project && !projects.some(row => row.id === project) && <option value={project}>{project}</option>}{projects.map(row => <option key={row.id} value={row.id}>{row.name || row.id}</option>)}</Field>
    {target.restore ? <><p>以后派的单将跟着默认走。</p><DeliveryFlowLine flow={data.default} workspaces={workspaces} /><p className="delivery-flow-note">以后改默认，这个项目也会跟着变。已经派出去的单不变。</p></> : <>
      <p className="delivery-flow-note">{data.projects[project] ? '这个项目已单独存过，下面是它原来的三格。' : '这个项目还跟默认；先把当前默认填进来，保存后才算单独存。'}</p>
      <DeliveryFlowFields value={draft} onChange={setDraft} workspaces={workspaces} disabled={submit.pending || disabled} presets />
      <p className="delivery-flow-note">只管这个项目以后派的单；默认和其他项目不变。已派出去的单不变。</p>
    </>}{submit.error && <ErrorState>{submit.error}</ErrorState>}
  </Dialog>;
}
