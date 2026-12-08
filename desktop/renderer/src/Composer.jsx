import React, { useLayoutEffect, useRef, useState } from 'react';
import { ErrorState } from './StatusMessage.jsx';
import Icon from './Icon.jsx';
import IconButton from './IconButton.jsx';
import ModelControls from './ModelControls.jsx';
import MentionPicker from './MentionPicker.jsx';
import CommandPicker from './CommandPicker.jsx';
import { commandModeOf } from './commands.js';
import useCommandPicker from './useCommandPicker.js';
import useComposerFiles from './composerFiles.js';
import { insertMention } from './mentions.js';
import { AttachmentList } from './Conversation.jsx';
import { isComposing } from './imeComposition.js';
import Tooltip from './Tooltip.jsx';

export default function Composer({ bridge, client, deviceId, value, onChange, onSend, onSendCommand, onListCommands, commandsSupported = true, onAbort, running, pending, disabled, recipient, placeholder = `给 ${recipient} 说句话…`, runner, provider, providers, capabilities, launchReady, onSaveSettings, model, effort, windowId, agent, mentionAgents, avatars, attachments = [], renderAttachments, onAddFiles, onRemoveAttachment, attachmentsAllowed = false }) {
  const field = useRef(null), picker = useRef(null);
  const [savingModel, setSavingModel] = useState(false);
  const commands = useCommandPicker({ value, onChange, onSendCommand, onListCommands, capabilities, field });
  const { commandPicker, commandError, openCommandPicker, closeCommandPicker, change } = commands;
  const locked = disabled || pending || savingModel;
  const commandMode = commandModeOf(value) && !!onSendCommand;
  const { canAttach, dragging, notice, setNotice, addFiles, paste, dragHandlers } = useComposerFiles({ locked, commandMode, attachmentsAllowed, onAddFiles, field, value, onChange: change });
  const hasContent = value.trim() || (attachmentsAllowed && attachments.length);
  const stopping = running && !hasContent;
  useLayoutEffect(() => { if (field.current) { field.current.style.height = 'auto'; field.current.style.height = `${Math.min(120, Math.max(24, field.current.scrollHeight))}px`; } }, [value]);

  const sendCurrent = event => {
    event.preventDefault();
    if (locked || !hasContent) return;
    setNotice('');
    if (commandMode) {
      commands.sendCommand(value);
      return;
    }
    onSend();
  };
  const keyDown = event => {
    if (commands.keyDown(event)) return;
    if (event.key === 'Enter' && !event.shiftKey && !isComposing(event)) sendCurrent(event);
  };
  const previews = attachmentsAllowed && attachments.length > 0 && <AttachmentList deviceId={deviceId} attachments={attachments} onRemove={locked ? undefined : id => { setNotice(''); onRemoveAttachment(id); }} />;
  return <div className="composer-stack">
    {previews && (renderAttachments ? renderAttachments(previews) : previews)}
    <form className={`composer ${dragging ? 'drag-active' : ''}`} onSubmit={sendCurrent} {...dragHandlers}>
    {commandPicker && <CommandPicker {...commands.pickerProps} />}
    {commandError && <ErrorState>{commandError}</ErrorState>}
    <div className={`composer-input-row${commandMode ? ' command-mode' : ''}`}>
      {commandMode && <span className="command-badge">命令</span>}
      <textarea ref={field} rows={1} className={`conversation-input composer-textarea${commandMode ? ' command-input' : ''}`} aria-label="Message" placeholder={placeholder} value={value} onChange={event => change(event.target.value)} onPaste={paste} disabled={locked} onKeyDown={keyDown} />
    </div>
    {commandMode && <small className="command-hint">命令模式：开头带个空格就是普通的话</small>}
    <div className="composer-toolbar"><input ref={picker} type="file" multiple hidden disabled={!canAttach} aria-label="选择图片或文件" onChange={event => { addFiles(event.target.files); event.target.value = ''; }} />
      <span className="composer-toolbar-left"><Tooltip text={attachmentsAllowed ? (commandMode ? '命令不带附件' : '添加图片或文件') : '群里暂不支持附件'}><span className="attachment-trigger"><IconButton size="compact" className="attach-button" type="button" disabled={!canAttach} aria-label={attachmentsAllowed ? '添加图片或文件' : '群里暂不支持附件'} onClick={() => picker.current?.click()}><Icon name="attachment" size={17} /></IconButton></span></Tooltip>
      {onSendCommand && <Tooltip text={commandsSupported ? '命令行' : '那台的后台升级以后才有'}><span className="command-trigger"><IconButton size="compact" className="command-button" type="button" disabled={locked || !commandsSupported} aria-label="命令行" aria-haspopup="listbox" aria-expanded={!!commandPicker} onClick={() => (commandPicker ? closeCommandPicker() : openCommandPicker(commandModeOf(value) ? value.slice(1) : '', !commandModeOf(value)))}><Icon name="console" size={17} /></IconButton></span></Tooltip>}</span>
      <div className="composer-options"><>{mentionAgents ? <MentionPicker agents={mentionAgents} avatars={avatars} disabled={locked} onSelect={token => { const input = field.current; const result = insertMention(value, input.selectionStart, input.selectionEnd, token); onChange(result.text); requestAnimationFrame(() => { input.focus(); input.setSelectionRange(result.cursor, result.cursor); }); }} /> : <ModelControls client={client} runner={runner} provider={provider} providers={providers} capabilities={capabilities} model={model} effort={effort} ready={launchReady && !disabled && !pending} onSave={onSaveSettings} onSaving={setSavingModel} windowId={windowId} currentWindow={agent} />}</><IconButton size="compact" type={stopping ? 'button' : 'submit'} className={`composer-send ${stopping ? 'stop-button' : ''}`} aria-label={stopping ? 'Interrupt reply' : 'Send message'} disabled={locked || (!stopping && !hasContent)} onClick={stopping ? onAbort : undefined}>{stopping ? <span className="stop-square" /> : <Icon name="forward" size={13} />}</IconButton></div>
    </div>
    {dragging && <div className="drop-overlay">松开以添加图片或文件</div>}
    </form>
    {!attachmentsAllowed && <small className="attachment-notice">群里暂不支持附件</small>}
    {notice && <p className="attachment-notice" role="status">{notice}</p>}
  </div>;
}
