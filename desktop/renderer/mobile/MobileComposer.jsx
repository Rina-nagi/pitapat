import React, { useEffect, useRef, useState } from 'react';
import { ArrowUpIcon } from '@phosphor-icons/react/dist/csr/ArrowUp';
import { PlusIcon } from '@phosphor-icons/react/dist/csr/Plus';
import { SquareIcon } from '@phosphor-icons/react/dist/csr/Square';
import { AttachmentList } from '../src/Conversation.jsx';
import { attachmentType } from '../src/attachmentType.js';
import { avatarFor } from '../src/avatars.js';
import Icon from '../src/Icon.jsx';
import { EmptyState, ErrorState, LoadingState } from '../src/StatusMessage.jsx';
import { insertMention, mentionMembers } from '../src/mentions.js';
import MobileIconButton from '../src/MobileIconButton.jsx';
import useMobileInputLayout from './mobileInputLayout.js';
import { useSubmit } from '../src/useSubmit.js';

export default function MobileComposer({ deviceId, value, onChange, onSend, onAbort, running, pending, connected, name, attachments = [], renderAttachments, onAddFiles, onRemoveAttachment, imagesAllowed = true, filesAllowed = true, mentionAgents, mentionReady = true, avatars = {}, mentionInitials = false, disabled = false, placeholder = `给${name}发消息…`, follow }) {
  const picker = useRef(null), field = useRef(null), root = useRef(null), frame = useRef(null), dismissSelect = useRef(false);
  const [attachmentNotice, setAttachmentNotice] = useState(null), [mention, setMention] = useState(null);
  const { pending: interrupting, error, setError, run: interrupt } = useSubmit({ errorText: reason => reason.message || '未能打断，请重试。' });
  const notice = error ? { text: error, failed: true } : attachmentNotice;
  const setNotice = value => { setError(null); setAttachmentNotice(value); };
  const showAdded = (formatRefused, added) => {
    const text = [formatRefused ? '这张图的格式发不了，换一张试试' : '', added?.notice].filter(Boolean).join('；');
    setNotice(text ? { text, failed: formatRefused || added.refused } : null);
  };
  const inputLayout = useMobileInputLayout(field, value, attachments.length, { root, frame, follow });
  const pickerEvents = { onPointerDownCapture: inputLayout.preparePicker, onKeyDownCapture: inputLayout.preparePicker };
  const locked = pending || disabled || interrupting;
  useEffect(() => {
    if (!mention) return;
    const outside = event => { if (!root.current?.contains(event.target)) setMention(null); };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [mention]);
  useEffect(() => { if (locked || !connected) setMention(null); }, [locked, connected]);
  const hasContent = value.trim() || (imagesAllowed && attachments.length);
  const canSend = connected && !locked && hasContent;
  const stopping = onAbort && running && !hasContent;
  const chooseFiles = () => {
    if (locked || !imagesAllowed) return;
    setMention(null); inputLayout.openPicker(picker.current, () => setNotice({ text: '附件选择器没能打开，请再点一次。', failed: true }));
  };
  const addFiles = event => {
    const incoming = [...event.target.files];
    event.target.value = '';
    if (!locked && imagesAllowed) {
      const files = filesAllowed ? incoming : incoming.filter(file => /^image\/(png|jpeg|gif|webp)$/.test(attachmentType(file)));
      showAdded(files.length !== incoming.length, files.length ? onAddFiles(files) : null);
    }
    inputLayout.restorePicker();
  };
  const submit = event => {
    event.preventDefault();
    if (locked || !connected) return;
    if (stopping) return interrupt(() => { setAttachmentNotice(null); return onAbort(); });
    if (canSend) { setNotice(null); setMention(null); onSend(); }
  };
  const updateMention = input => {
    if (dismissSelect.current) { dismissSelect.current = false; return; }
    if (mention?.button) {
      setMention(current => current?.button && (current.start !== input.selectionStart || current.end !== input.selectionEnd) ? { ...current, start: input.selectionStart, end: input.selectionEnd } : current);
      return;
    }
    if (!mentionAgents || input.selectionStart !== input.selectionEnd) { setMention(null); return; }
    const before = input.value.slice(0, input.selectionStart), match = before.match(/(?:^|\s)@([^\s@]*)$/u);
    setMention(match ? { start: before.lastIndexOf('@'), end: input.selectionStart, query: match[1] } : null);
  };
  const members = mention && mentionReady ? mentionMembers(mentionAgents || {}).filter(member => `${member.name} ${member.id}`.toLowerCase().includes(mention.query.toLowerCase())) : [];
  const previews = imagesAllowed && attachments.length > 0 && <AttachmentList deviceId={deviceId} attachments={attachments} onRemove={locked ? undefined : id => { setNotice(null); onRemoveAttachment(id); }}>
    <MobileIconButton {...pickerEvents} className="mobile-add-attachment" label="继续添加附件" disabled={locked} onClick={chooseFiles}><PlusIcon size={18} weight="light" /></MobileIconButton>
  </AttachmentList>;
  return <form ref={root} className="mobile-composer" onKeyDown={event => { if (event.key === 'Escape' && mention) { event.stopPropagation(); setMention(null); dismissSelect.current = true; field.current?.focus(); } }} onSubmit={submit}>
    {mention && !locked && connected && <div className="mobile-mention-menu" role="group" aria-label="选择要唤醒的成员">
      {!mentionReady ? <LoadingState>正在读取群成员…</LoadingState> : !members.length && <EmptyState>没有匹配的群成员</EmptyState>}
      {members.map(member => <button key={member.id} type="button" onClick={() => {
        if (locked || !connected || !mentionReady || !Object.hasOwn(mentionAgents || {}, member.id)) return;
        const current = mentionMembers(mentionAgents).find(item => item.id === member.id);
        const result = insertMention(value, mention.start, mention.end, current.token);
        onChange(result.text); setMention(null);
        requestAnimationFrame(() => { field.current?.focus(); field.current?.setSelectionRange(result.cursor, result.cursor); });
      }}>{mentionInitials && !avatars[member.id] ? <span className="mobile-mention-initial" aria-hidden="true">{Array.from(member.name)[0]}</span> : <img src={avatars[member.id] || avatarFor(member.id, undefined, member.name)} alt="" />}<span>{member.name}{member.duplicate && <small>{member.id}</small>}</span></button>)}
    </div>}
    {previews && (renderAttachments ? renderAttachments(previews) : previews)}
    <div ref={frame} className="mobile-input-frame">
    <div className="mobile-input-seat">
      {imagesAllowed && <MobileIconButton {...pickerEvents} label="添加图片或文件" disabled={locked} onClick={chooseFiles}><Icon name="attachment" size={18} /></MobileIconButton>}
      {mentionAgents && <MobileIconButton label="选择要@的成员" aria-expanded={!!mention} disabled={locked || !connected || !mentionReady} onClick={() => {
        if (locked || !connected || !mentionReady) return;
        dismissSelect.current = false;
        setMention(mention ? null : { start: field.current?.selectionStart ?? value.length, end: field.current?.selectionEnd ?? value.length, query: '', button: true });
      }}><span aria-hidden="true">@</span></MobileIconButton>}
      <textarea ref={field} onFocus={inputLayout.schedule} onBlur={inputLayout.onBlur} aria-label="消息" placeholder={placeholder} rows={1} value={value} disabled={locked}
        onChange={event => { dismissSelect.current = false; onChange(event.target.value); if (mention?.button) setMention(null); else updateMention(event.target); }}
        onSelect={event => updateMention(event.target)}
        onPaste={event => {
          if (locked || !imagesAllowed) return;
          const files = [...(event.clipboardData?.files || [])].filter(file => filesAllowed || /^image\/(png|jpeg|gif|webp)$/.test(attachmentType(file)));
          if (!files.length) return;
          if (!event.clipboardData.getData('text/plain')) event.preventDefault();
          showAdded(false, onAddFiles(files));
        }} />
      <MobileIconButton type="submit" className="mobile-send" label={interrupting ? '正在打断' : pending ? '正在发送' : stopping ? '打断' : running ? '插话' : '发送'} disabled={stopping ? !connected || locked : !canSend} aria-busy={!!pending || interrupting}>{stopping ? <SquareIcon size={14} weight="fill" /> : <ArrowUpIcon size={16} weight="regular" />}</MobileIconButton>
    </div>
    </div>
    {notice && (notice.failed ? <ErrorState>{notice.text}</ErrorState> : <p className="mobile-attachment-notice" role="status">{notice.text}</p>)}
    {imagesAllowed && <input ref={picker} className="mobile-image-picker" type="file" accept={filesAllowed ? undefined : 'image/png,image/jpeg,image/gif,image/webp'} multiple aria-label="选择附件" disabled={locked} onChange={addFiles} onCancelCapture={inputLayout.restorePicker} />}
  </form>;
}
