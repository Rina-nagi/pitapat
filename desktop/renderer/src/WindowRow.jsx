import React, { useRef, useState } from 'react';
import ContextMenu, { contextMenuHandlers } from './ContextMenu.jsx';
import { ArchiveIcon } from '@phosphor-icons/react/dist/csr/Archive';
import { PencilSimpleIcon } from '@phosphor-icons/react/dist/csr/PencilSimple';
import { PhoneIcon } from '@phosphor-icons/react/dist/csr/Phone';
import ArchiveDialog from './ArchiveDialog.jsx';
import { useSubmitEach } from './useSubmit.js';
import { profileError } from './profileActions.js';
import RenameDialog from './RenameDialog.jsx';
import { EditableAvatar } from './EditableIdentity.jsx';
import { Status } from './Conversation.jsx';
import Tooltip from './Tooltip.jsx';
import { errorKinds, statusLabels, turnRunning } from './windowStatus.js';
import { windowIssueLabels } from './humanReviewHoldLabel.js';
import { quotaSwapLabel } from './quotaSwapLabel.js';
import { companionWindowState, dormantWindowStatus } from './companionWindowState.js';
import './companion-relay.css';
import useCallSummary from './useCallSummary.js';
import './window-call-mark.css';

export default function WindowRow({ id, name, displayName, avatar, status, humanReviewHold, modelFailure, quotaSwap, sideThread, brain, companion, collected = false, selected, onSelect, onSaveAvatar, onRename, onArchive, pending = false, approvalCount = 0, callBridge, deviceId }) {
  const select = useRef(null), returnFocus = useRef(null);
  const [open, setOpen] = useState(null), [renaming, setRenaming] = useState(false), [archiving, setArchiving] = useState(false), [keyboardFocus, setKeyboardFocus] = useState(false);
  const busy = turnRunning(status) || status === 'needs_input';
  const { isPending, run } = useSubmitEach(), [archiveError, setArchiveError] = useState('');
  const confirmArchive = () => {
    if (busy || pending) return;
    return run('archive', () => { setArchiveError(''); return onArchive(); }, {
      onSuccess: () => setArchiving(false), onError: failure => setArchiveError(profileError(failure, '归档')),
    });
  };
  const awaiting = !collected && status !== 'login-required' && approvalCount > 0;
  const issueLabels = windowIssueLabels(humanReviewHold, modelFailure);
  const swapLabel = quotaSwapLabel(quotaSwap);
  const companionState = companionWindowState(companion);
  const dormantStatus = dormantWindowStatus(companionState, status);
  const word = awaiting ? `${statusLabels.waiting_approval} · ${approvalCount}` : statusLabels[status] || status;
  const details = [...new Set([errorKinds[status], ...(status === 'login-required' ? [] : issueLabels)].filter(Boolean))];
  const issueStatusText = dormantStatus || [word, details.join('；')].filter(Boolean).join(' · ');
  const call = useCallSummary(callBridge);
  const onCall = Boolean(call) && call.agentId === id && call.deviceId === deviceId;
  const statusText = [swapLabel ? `${issueStatusText}；${swapLabel}` : issueStatusText, onCall && '通话中'].filter(Boolean).join(' · ');
  const fullName = brain ? `${name} · ${brain}` : name;
  return <div className={`window-row ${selected ? 'selected' : ''}${sideThread ? ' has-side-thread' : ''}${collected ? ' is-collected' : ''}`} data-window={id} data-collected={collected || undefined} data-menu-open={Boolean(open) || undefined} ref={select} tabIndex={-1} onClick={event => { if (!pending && !event.target.closest('button, dialog, [role="menu"]')) onSelect(); }} {...contextMenuHandlers(setOpen, pending)}>
    <EditableAvatar src={avatar} name={name} small onSave={onSaveAvatar} disabled={pending} />
    <Tooltip text={keyboardFocus ? `${fullName}\n${statusText}` : fullName}><button ref={returnFocus} className={`window-select${sideThread ? ' has-side-thread' : ''}`} aria-current={selected ? 'page' : undefined} aria-label={name} aria-description={statusText} disabled={pending} onClick={onSelect} onFocus={event => setKeyboardFocus(event.target.matches(':focus-visible'))} onBlur={() => setKeyboardFocus(false)}>
      <span className="window-name">{displayName}</span>{companionState && <small className="companion-window-label">{companionState.label}</small>}{sideThread && <small className="window-side-thread">「{sideThread}」</small>}{issueLabels.map(label => <small className="human-review-hold-label" key={label}>{label}</small>)}{swapLabel && <small className="quota-swap-label">{swapLabel}</small>}{onCall && <PhoneIcon className="window-call-mark" size={14} weight="fill" aria-hidden="true" />}
    </button></Tooltip>
    <ContextMenu request={open} label={`${name}的菜单`} onClose={() => setOpen(null)} returnFocusRef={returnFocus} items={[
      { label: '重命名', icon: <PencilSimpleIcon size={15} weight="light" />, onSelect: () => setRenaming(true) },
      { label: '归档', icon: <ArchiveIcon size={15} weight="light" />, disabled: busy || pending, title: busy ? '等这只鼠忙完再归档' : undefined, onSelect: () => { setArchiveError(''); setArchiving(true); } },
    ]} />
    {renaming && <RenameDialog name={name} onSave={onRename} onClose={() => setRenaming(false)} returnFocusRef={select} errorText={profileError} />}
    {archiving && <ArchiveDialog name={name} onConfirm={confirmArchive} onClose={() => { if (!isPending('archive')) setArchiving(false); }} busy={busy || pending} saving={isPending('archive')} error={archiveError} />}
    <Tooltip text={statusText}><span className="window-status">{awaiting ? <button className="window-approval-button" disabled={pending} onClick={onSelect} aria-label={`${name}有${approvalCount}个工具请求等你确认`}><Status status={status} label={dormantStatus} /></button> : <Status status={status} label={dormantStatus} />}</span></Tooltip>
  </div>;
}
