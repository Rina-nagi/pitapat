import React, { useState } from 'react';
import { useSubmit } from '../useSubmit.js';
import Dialog from '../Dialog.jsx';
import Button from '../Button.jsx';
import Field from '../Field.jsx';
import ProjectPrefixError from './ProjectPrefixError.jsx';

export default function ProjectEditDialog({ api, project, field, projects, onClose, onSaved }) {
  const [value, setValue] = useState(project[field]);
  const { pending: busy, error, setError, run } = useSubmit({ errorText: failure => failure });
  const label = field === 'name' ? '改名' : '改单号前缀';

  function submit(event) {
    event.preventDefault();
    if (!value.trim()) return;
    return run(() => api(`/api/projects/${encodeURIComponent(project.id)}`, { method: 'PATCH', body: { [field]: value } }), { onSuccess: () => onSaved() });
  }

  const close = () => { if (!busy) onClose(); };
  return <Dialog className="project-dialog" aria-label={label} title={<>{project.name} · {label}</>} onCloseRequest={close} onSubmit={submit} actions={<><Button onClick={close} disabled={busy}>取消</Button><Button variant="primary" type="submit" disabled={busy || !value.trim()}>保存</Button></>}>
      <label>{field === 'name' ? '名字' : '单号前缀（2–5 个大写字母）'}<Field autoFocus aria-label={label} value={value} disabled={busy} onChange={event => { setValue(event.target.value); setError(null); }} /></label>
      <ProjectPrefixError error={error} prefix={value} projects={projects} onSuggestion={suggestion => { setValue(suggestion); setError(null); }} />
  </Dialog>;
}
