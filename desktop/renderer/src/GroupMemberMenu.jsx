import React, { useRef, useState } from 'react';
import ContextMenu, { contextMenuHandlers } from './ContextMenu.jsx';
import { ArchiveIcon } from '@phosphor-icons/react/dist/csr/Archive';
import { PencilSimpleIcon } from '@phosphor-icons/react/dist/csr/PencilSimple';
import ArchiveDialog from './ArchiveDialog.jsx';
import { useSubmitEach } from './useSubmit.js';
import { profileError } from './profileActions.js';
import RenameDialog from './RenameDialog.jsx';
import { turnRunning } from './windowStatus.js';

export default function GroupMemberMenu({ name, status, onRename, onArchive, pending = false, children }) {
  const select = useRef(null);
  const [open, setOpen] = useState(null), [renaming, setRenaming] = useState(false), [archiving, setArchiving] = useState(false);
  const busy = turnRunning(status) || status === 'needs_input';
  const { isPending, run } = useSubmitEach(), [archiveError, setArchiveError] = useState('');
  const confirmArchive = () => {
    if (busy || pending) return;
    return run('archive', () => { setArchiveError(''); return onArchive(); }, {
      onSuccess: () => setArchiving(false), onError: failure => setArchiveError(profileError(failure, '归档')),
    });
  };
  return <div className="group-member-label" ref={select} tabIndex={0} aria-label={`${name}，右键重命名或归档`} {...contextMenuHandlers(setOpen, pending)}>
    {children}
    <ContextMenu request={open} label={`${name}的菜单`} onClose={() => setOpen(null)} items={[
      { label: '重命名', icon: <PencilSimpleIcon size={15} weight="light" />, onSelect: () => setRenaming(true) },
      { label: '归档', icon: <ArchiveIcon size={15} weight="light" />, disabled: busy || pending, title: busy ? '等这只鼠忙完再归档' : undefined, onSelect: () => { setArchiveError(''); setArchiving(true); } },
    ]} />
    {renaming && <RenameDialog name={name} onSave={onRename} onClose={() => setRenaming(false)} returnFocusRef={select} errorText={profileError} />}
    {archiving && <ArchiveDialog name={name} onConfirm={confirmArchive} onClose={() => { if (!isPending('archive')) setArchiving(false); }} busy={busy || pending} saving={isPending('archive')} error={archiveError} />}
  </div>;
}
