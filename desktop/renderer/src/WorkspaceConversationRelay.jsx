import React from 'react';
import Switch from './Switch.jsx';
import HandoffModeSelector from './HandoffModeSelector.jsx';
import { ErrorState } from './StatusMessage.jsx';
import { useSubmit } from './useSubmit.js';
import './companion-relay.css';

const contents = [
  { value: 'messages', label: '仅对话消息（默认）', description: '切得快，占用少' },
  { value: 'messages_and_tools', label: '对话消息和工具记录', description: '新窗口也知道之前读过哪些文件、做过什么，占用更多' },
];

export default function WorkspaceConversationRelay({ workspace, onSave, disabled, onSavingChange }) {
  const { pending, error, run } = useSubmit({ errorText: () => '没保存成功，设置保持原样；请检查连接后再试。' });
  const relay = workspace.conversationRelay;
  const save = async patch => {
    if (disabled || pending || !onSavingChange(true)) return;
    try { await run(() => onSave({ conversationRelay: patch })); }
    finally { onSavingChange(false); }
  };
  if (!relay) return null;
  return <section className="workspace-conversation-relay" aria-labelledby="workspace-relay-title" aria-busy={pending}>
    <div className="workspace-relay-heading"><h3 id="workspace-relay-title">对话接力</h3><Switch aria-labelledby="workspace-relay-title" aria-describedby="workspace-relay-help workspace-relay-scope" aria-checked={relay.enabled} disabled={disabled || pending} onClick={() => save({ enabled: !relay.enabled })} /></div>
    <p id="workspace-relay-help">{relay.enabled ? '切换到另一扇主窗时，带着之前的对话接着聊，不用从头开始。切过去以后，原来那扇自动休眠。' : '关闭时，每扇主窗各聊各的。'}</p>
    <p className="settings-note" id="workspace-relay-scope">仅限陪伴工作区的主窗。</p>
    {relay.enabled && <><HandoffModeSelector id="workspace-relay-content" label="接力内容" options={contents} value={relay.content} disabled={disabled || pending} onChange={content => { if (content !== relay.content) return save({ content }); }} /><p className="settings-note">选择后即生效，不另点保存。</p></>}
    {error && <ErrorState>{error}</ErrorState>}
  </section>;
}
