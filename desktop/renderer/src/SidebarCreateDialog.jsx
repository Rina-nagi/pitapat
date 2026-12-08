import React, { useEffect, useRef, useState } from 'react';
import Dialog from './Dialog.jsx';
import Button from './Button.jsx';
import { ErrorState, LoadingState } from './StatusMessage.jsx';
import { selectableMembers } from './mentions.js';
import { FolderOpenIcon } from '@phosphor-icons/react/dist/csr/FolderOpen';
import { useSubmit } from './useSubmit.js';

export default function SidebarCreateDialog({ kind, deviceName, agents = {}, connected, onCreateWorkspace, onRequestMeeting, onClose, pickDirectory }) {
  const closeButton = useRef(null), mounted = useRef(false), directoryVersion = useRef(0);
  const [name, setName] = useState(''), [workDir, setWorkDir] = useState('');
  const [opening, setOpening] = useState(''), [members, setMembers] = useState([]), [picking, setPicking] = useState(false);
  const { pending: saving, error, setError, run } = useSubmit({ errorText: error => error.message || '未能保存，请重试。' });
  const workspace = kind === 'workspace';
  const title = workspace ? '新建工作区' : '新建群聊';
  const eligible = selectableMembers(agents).filter(([, agent]) => agent.transport !== 'terminal');
  const locked = saving || picking;
  const canSubmit = connected && !locked && name.trim() && (workspace ? workDir.trim() : opening.trim() && members.some(id => eligible.some(([other]) => other === id)));
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; directoryVersion.current++; }; }, []);
  const close = () => { if (!locked) onClose(); };
  const chooseDirectory = async () => {
    if (!pickDirectory) return;
    const version = ++directoryVersion.current; setPicking(true); setError('');
    try { const path = await pickDirectory(workDir); if (mounted.current && version === directoryVersion.current && path) setWorkDir(path); }
    catch (error) { if (mounted.current) setError(error.message || '未能打开文件夹选择器。'); }
    finally { if (mounted.current) setPicking(false); }
  };
  const submit = event => {
    event.preventDefault(); if (!canSubmit) return;
    return run(() => workspace ? onCreateWorkspace({ displayName: name.trim(), workDir: workDir.trim() })
      : onRequestMeeting({ topic: name.trim(), opening: opening.trim(), members: members.filter(id => eligible.some(([other]) => other === id)) }), { onSuccess: onClose });
  };
  return <Dialog className="sidebar-create-dialog" title={deviceName ? `在 ${deviceName} 上${title}` : title} titleId="sidebar-create-title" closeLabel="关闭新建窗口" closeDisabled={locked} closeButtonRef={closeButton} initialFocusRef={closeButton} onCloseRequest={close} onSubmit={submit} actions={<><Button disabled={locked} onClick={close}>取消</Button><Button variant="primary" type="submit" disabled={!canSubmit}>{saving ? '正在保存…' : workspace ? '新建' : '开会'}</Button></>}>
      <label>{workspace ? '工作区名字' : '会议室名称'}<input aria-label={workspace ? '工作区名字' : '会议室名称'} value={name} maxLength={120} placeholder={workspace ? '例如：我的项目' : '例如：设计讨论'} disabled={locked} autoFocus onChange={event => setName(event.target.value)} /></label>
      {workspace ? <label>默认工作文件夹<div className="create-directory"><input aria-label="默认工作文件夹" value={workDir} placeholder="选择或输入文件夹路径" disabled={locked} onChange={event => { directoryVersion.current++; setWorkDir(event.target.value); }} />{pickDirectory && <button type="button" aria-label="选择工作文件夹" disabled={locked || !connected} onClick={chooseDirectory}><FolderOpenIcon size={18} weight="light" /></button>}</div></label> : <label>开场白<textarea aria-label="开场白" value={opening} placeholder="先对大家说一句，开始讨论" disabled={locked} onChange={event => setOpening(event.target.value)} /></label>}
      {!workspace && <><fieldset disabled={locked}><legend>参会成员 · 按勾选顺序</legend><div className="create-members">{eligible.map(([id, agent]) => <label key={id}><input type="checkbox" checked={members.includes(id)} onChange={event => setMembers(current => event.target.checked ? [...current, id] : current.filter(value => value !== id))} />{agent.displayName || id}</label>)}</div></fieldset><p className="create-note">{eligible.length ? '由你直接开会，开场白发出后按勾选顺序轮流说话。' : '先创建一个可以参会的窗口。'}</p></>}
      {!connected && <LoadingState>正在连接服务，请稍后…</LoadingState>}
      {error && <ErrorState>{error}</ErrorState>}
  </Dialog>;
}
