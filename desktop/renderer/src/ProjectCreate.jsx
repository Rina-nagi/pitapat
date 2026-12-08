import React, { useState } from 'react';
import { ErrorState } from './StatusMessage.jsx';
import { useSubmit } from './useSubmit.js';

export default function ProjectCreate({ service, connected, onOpen, onCancel }) {
  const [name, setName] = useState('');
  const { pending: saving, error, run } = useSubmit({ errorText: error => error.message });
  const create = event => {
    event.preventDefault();
    if (!service || !connected || !name.trim()) return;
    return run(() => service.create(name.trim()), { onSuccess: project => onOpen(project.name) });
  };
  return <form className="file-project-create" aria-label="新建项目" onSubmit={create}>
    <label>项目名称<input autoFocus aria-label="项目名称" value={name} onChange={event => setName(event.target.value)} disabled={saving} placeholder="给项目起个名字" /></label>
    <button disabled={!connected || !service || saving || !name.trim()}>{saving ? '创建中…' : '创建并打开'}</button><button type="button" onClick={onCancel}>取消</button>
    {error && <ErrorState>{error}</ErrorState>}
  </form>;
}
