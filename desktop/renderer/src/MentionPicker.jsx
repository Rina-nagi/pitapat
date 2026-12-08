import React, { useEffect, useRef, useState } from 'react';
import Button from './Button.jsx';
import IconButton from './IconButton.jsx';
import { avatarFor } from './avatars.js';
import { mentionMembers } from './mentions.js';
import useOverlayDismiss from './useOverlayDismiss.js';
import { EmptyState } from './StatusMessage.jsx';

export default function MentionPicker({ agents, avatars = {}, disabled, onSelect, triggerLabel = '＠' }) {
  const surface = useRef(null), trigger = useRef(null), [open, setOpen] = useState(false);
  const members = mentionMembers(agents);
  useEffect(() => {
    if (!open) return;
    if (disabled) { setOpen(false); return; }
    surface.current?.querySelector('[role="menuitem"]')?.focus();
  }, [open, disabled]);
  useOverlayDismiss({ open: open && !disabled, surface, trigger, onClose: () => setOpen(false) });
  return <div className="mention-anchor" onKeyDown={event => {
    if (open && ['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      const items = [...surface.current.querySelectorAll('[role="menuitem"]')], index = items.indexOf(document.activeElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
      items[next]?.focus();
    }
  }}>
    <IconButton size="compact" ref={trigger} type="button" className="mention-trigger" aria-label="唤醒群成员" aria-haspopup="menu" aria-expanded={open} disabled={disabled} onClick={() => setOpen(!open)}>{triggerLabel}</IconButton>
    {open && <div ref={surface} className="mention-menu" role="menu" aria-label="选择要唤醒的成员">
      {!members.length && <EmptyState>还没有群成员</EmptyState>}
      {members.map(member => <Button variant="menu" className="mention-member" key={member.id} type="button" role="menuitem" onClick={() => { setOpen(false); onSelect(member.token); }}>
        <img src={avatars[member.id] || avatarFor(member.id, undefined, member.name)} alt="" />
        <span>{member.name}{member.duplicate && <small>{member.id}</small>}</span>
      </Button>)}
    </div>}
  </div>;
}
