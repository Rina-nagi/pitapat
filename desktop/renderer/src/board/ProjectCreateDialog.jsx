import React, { useEffect, useState } from 'react';
import { useSubmit } from '../useSubmit.js';
import { useBoardReader } from './board-read-store.js';
import Dialog from '../Dialog.jsx';
import Button from '../Button.jsx';
import { ErrorState } from '../StatusMessage.jsx';
import Field from '../Field.jsx';
import ProjectPrefixError from './ProjectPrefixError.jsx';
import { boardApiErrorMessage } from './board-api-error.js';
import { projectPath } from './board-data.js';

export default function ProjectCreateDialog({ api, initial, projects, homeDir, onClose, onCreated }) {
  const [name, setName] = useState(initial.name || '');
  const [manualPrefix, setManualPrefix] = useState(null);
  const { pending: busy, error, setError, run } = useSubmit({ errorText: failure => failure });
  const [suggestion, reader] = useBoardReader({ prefix: '', error: '' }, [api, name], api);
  const prefix = manualPrefix ?? (name.trim() ? suggestion.prefix : '');

  useEffect(() => {
    const store = reader.current;
    if (!name.trim()) { store.read(({ patch }) => patch({ prefix: '' })); return; }
    const timer = setTimeout(() => store.read(async ({ signal, readStep, commit }) => {
      const result = await readStep(() => api(`/api/projects/prefix-suggestion?name=${encodeURIComponent(name)}`, { signal }));
      commit({ prefix: result.prefix, error: '' });
    }, { onError: (failure, { commit }) => commit({ ...store.snapshot(), error: boardApiErrorMessage(failure, '前缀建议没读到，可以自己填。') }) }), 250);
    return () => clearTimeout(timer);
  }, [api, name]);

  function changeName(value) {
    if (value !== name) reader.current.select(name);
    setName(value);
    setError(null);
  }

  function changePrefix(value) {
    setManualPrefix(value);
    setError(null);
  }

  function submit(event) {
    event.preventDefault();
    if (!name.trim() || !prefix) return;
    return run(() => api('/api/projects', { method: 'POST', body: { name, prefix, ...(initial.repo ? { repo: initial.repo } : {}) } }), { onSuccess: onCreated });
  }

  const close = () => { if (!busy) onClose(); };
  return <Dialog className="project-dialog" aria-label="加入项目" title={initial.repo ? '加入项目' : '新建一个空项目'} onCloseRequest={close} onSubmit={submit} actions={<><Button disabled={busy} onClick={close}>取消</Button><Button variant="primary" type="submit" disabled={busy || !name.trim() || !prefix}>{busy ? '正在建…' : '建好'}</Button></>}>
      <label>名字<Field autoFocus aria-label="名字" value={name} disabled={busy} onChange={event => changeName(event.target.value)} /></label>
      <label>单号前缀（2–5 个大写字母）<Field aria-label="单号前缀" value={prefix} disabled={busy} onChange={event => changePrefix(event.target.value)} /></label>
      <small>单号会是 {prefix || 'XX'}-001 这样</small>
      <ProjectPrefixError error={error} prefix={prefix} projects={projects} onSuggestion={changePrefix} />
      {suggestion.error && <ErrorState>{suggestion.error}</ErrorState>}
      {initial.repo && <label>代码仓库（这台电脑上）<output className="project-repo">{projectPath(initial.repo, homeDir)}</output></label>}
      <p className="muted">还会建一个放文档的文件夹，功能地图会自动生成在里面</p>
  </Dialog>;
}
