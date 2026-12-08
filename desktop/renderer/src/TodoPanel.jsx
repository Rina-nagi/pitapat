import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ListChecksIcon } from '@phosphor-icons/react/dist/csr/ListChecks';
import Icon from './Icon.jsx';
import Tooltip from './Tooltip.jsx';
import useOverlayDismiss, { restoreOverlayFocus } from './useOverlayDismiss.js';
import './todo-panel.css';

export default function TodoPanel({ todo, disconnected = false, containerRef, triggerLabel, closeLabel, iconOnly = false }) {
  const [open, setOpen] = useState(false), [expanded, setExpanded] = useState(false);
  const trigger = useRef(null), panel = useRef(null), id = useId();
  const items = todo?.items || [], empty = items.length === 0;
  useEffect(() => { setOpen(false); setExpanded(false); }, [todo?.sessionId, empty]);
  useLayoutEffect(() => {
    if (!open) return;
    const container = containerRef.current, button = trigger.current, popup = panel.current;
    const position = () => {
      const bounds = container.getBoundingClientRect(), anchor = button.getBoundingClientRect();
      if (!bounds.width || !anchor.width) return;
      const width = Math.min(340, bounds.width - 16), top = Math.max(0, anchor.bottom + 8 - bounds.top);
      const left = Math.max(8, Math.min(anchor.left + anchor.width / 2 - bounds.left - width / 2, bounds.width - 8 - width));
      Object.assign(popup.style, { left: `${left}px`, top: `${top}px`, width: `${width}px`, maxHeight: `${Math.max(0, Math.min(bounds.bottom, window.innerHeight) - bounds.top - top - 8)}px` });
    };
    const resize = new ResizeObserver(position);
    for (const node of [container, button, button.parentElement.parentElement]) resize.observe(node);
    window.addEventListener('resize', position);
    document.addEventListener('scroll', position, true);
    position();
    return () => { resize.disconnect(); window.removeEventListener('resize', position); document.removeEventListener('scroll', position, true); };
  }, [open, containerRef]);
  useEffect(() => { if (open) panel.current?.focus(); }, [open]);
  useOverlayDismiss({ open: open && !empty, surface: panel, trigger, onClose: () => setOpen(false) });
  if (empty) return null;
  const done = items.filter(item => item.status === 'done').length, hidden = items.slice(5);
  return <div className="todo-panel-anchor">
    <Tooltip text="待办"><button ref={trigger} className="todo-panel-trigger" aria-label={triggerLabel ? `${triggerLabel} ${done}/${items.length}` : `待办 ${done}/${items.length}`} aria-expanded={open} aria-controls={id} aria-haspopup="dialog" onClick={() => setOpen(value => !value)}>
      <ListChecksIcon size={15} weight="light" aria-hidden="true" /><span>{triggerLabel && !iconOnly && `${triggerLabel} `}{done}/{items.length}</span>
    </button></Tooltip>
    {open && createPortal(<div className="todo-panel-overlay"><section ref={panel} id={id} className="todo-panel-popup popup" role="dialog" aria-label="Todo" tabIndex={-1}>
      <div className="todo-panel-heading"><h2>Todo</h2><span>{done}/{items.length} done</span>{closeLabel && <button type="button" className="close-button" aria-label={closeLabel} onClick={() => { setOpen(false); restoreOverlayFocus(trigger.current); }}><Icon name="close" size={12} /></button>}</div>
      <div className="todo-panel-scroll">
        <ol className="todo-panel-list">{(expanded ? items : items.slice(0, 5)).map((item, index) => <li key={index} className={`todo-panel-item is-${item.status}`}>
          <span className="todo-panel-mark" aria-label={item.status === 'done' ? 'Done' : item.status === 'in_progress' ? 'In progress' : 'Pending'}>{item.status === 'done' ? '✓' : item.status === 'in_progress' ? '●' : '○'}</span><span className="todo-panel-title">{item.title}</span>
        </li>)}</ol>
        {hidden.length > 0 && <button className="todo-panel-expand" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>{expanded ? 'Show less' : `… +${hidden.length} more (${hidden.filter(item => item.status === 'done').length} done)`}</button>}
      </div>
      {(todo.reminded || todo.lastReminderAt) && <p className="todo-panel-note" role="status">{Number.isFinite(todo.turnsSinceUpdate) ? `${todo.turnsSinceUpdate} turns without an update · Reminder sent` : 'Reminder sent'}</p>}
      {(disconnected || todo.unavailable) && <p className="todo-panel-note">Updates unavailable · Showing last received list</p>}
    </section></div>, containerRef.current)}
  </div>;
}
