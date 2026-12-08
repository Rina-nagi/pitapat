import React, { useRef, useState } from 'react';
import { useSubmit } from '../useSubmit.js';
import Dialog from '../Dialog.jsx';
import Button from '../Button.jsx';
import Field from '../Field.jsx';
import { ErrorState } from '../StatusMessage.jsx';
import { sideWindowPresentation } from '../sideWindowPresentation.js';
import { windowWorkspace } from '../sideWindows.js';

export default function ThreadShareDialog({ thread, client, agents, workspaces, sideWindows, connected, onSend, onClose }) {
  const [target, setTarget] = useState('');
  const { pending: sending, error, setError, run } = useSubmit({ errorText: failure => failure?.message || '话题没发出去，请稍后再试。' });
  const revision = useRef(client.revision());
  const windows = Object.entries(agents).map(([id, agent]) => {
    const presentation = sideWindowPresentation(sideWindows, { id, name: agent.displayName || id });
    const workspace = windowWorkspace(workspaces, sideWindows, id);
    return { id, label: [workspace?.displayName, presentation.name, presentation.thread].filter(Boolean).join(' · ') };
  });
  const ready = connected && client.device()?.state === 'ready' && revision.current === client.revision();
  const close = () => { if (!sending) onClose(); };
  const send = () => {
    if (!ready || !agents[target]) return;
    const message = `想和你聊聊这个话题：${thread.name}\n定到哪了：${thread.next || '还在讨论中'}\n线号：${thread.id || thread.name}\n请用 thread_show 读取「${thread.name}」的现有讨论再聊。这是分享话题，不是派单，不改负责人。`;
    return run(() => onSend(target, message), { onSuccess: sent => {
      if (sent === true) onClose();
      else setError('话题没发出去，请确认连接后再试。');
    } });
  };
  return <Dialog title="分享话题" titleId="thread-share-title" onCloseRequest={close} closeOnBackdrop actions={<><Button disabled={sending} onClick={close}>取消</Button><Button variant="primary" disabled={sending || !ready || !agents[target]} onClick={send}>{sending ? '发送中…' : '发送'}</Button></>}>
    <p>{thread.name}</p>
    <p className="muted">以你的名义发到所选窗口，带上线名和定到哪了，不附整包日志。</p>
    {windows.length ? <Field as="select" id="thread-share-window" label="发给哪个窗口" value={target} disabled={sending || !ready} onChange={event => { setTarget(event.target.value); setError(''); }}><option value="">选一个窗口</option>{windows.map(window => <option key={window.id} value={window.id}>{window.label}</option>)}</Field> : <p className="muted">这台还没有可以分享的窗口。</p>}
    {!ready && <p role="status">设备连接已改变，请连上后重新打开分享。</p>}
    {target && !agents[target] && <p role="status">这个窗口已不在清单里，请重新选择。</p>}
    {error && <ErrorState>{error}</ErrorState>}
  </Dialog>;
}
