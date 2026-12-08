import React, { useEffect, useRef } from 'react';
import Button from './Button.jsx';
import useOverlayDismiss, { restoreOverlayFocus } from './useOverlayDismiss.js';
import Tooltip from './Tooltip.jsx';
import './context-menu.css';

export function contextMenuRequest(event) {
  event.preventDefault();
  const { type, clientX, clientY, button, currentTarget } = event;
  return { type, clientX, clientY, button, pointerType: event.nativeEvent?.pointerType, anchor: currentTarget };
}

export function contextMenuHandlers(show, disabled = false) {
  const open = event => {
    if (event.target?.closest('dialog, [role="menu"]')) return;
    const request = contextMenuRequest(event);
    if (!disabled) show(request);
  };
  return { onContextMenu: open, onKeyDown: event => {
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) open(event);
  } };
}

function menuOrigin({ type, button, pointerType, clientX, clientY, anchor }) {
  if (type === 'contextmenu' && Number.isFinite(clientX) && Number.isFinite(clientY) && (button === 2 || pointerType === 'mouse' || clientX !== 0 || clientY !== 0)) {
    return { x: clientX + 2, y: clientY + 2 };
  }
  const { left, bottom } = anchor.getBoundingClientRect();
  return { x: left + 12, y: bottom + 4 };
}

export default function ContextMenu({ request, label, items, onClose, returnFocusRef, preview = false }) {
  const menu = useRef(null), trigger = useRef(null);
  useEffect(() => {
    if (!request || preview) return;
    const node = menu.current, { anchor } = request;
    trigger.current = anchor;
    // A context gesture's release can immediately dismiss an auto popover.
    node.showPopover();
    const place = () => {
      const { x, y } = menuOrigin(request);
      const { width, height } = node.getBoundingClientRect();
      const gap = parseFloat(getComputedStyle(node).getPropertyValue('--menu-viewport-gap'));
      node.style.left = `${Math.max(gap, Math.min(x, document.documentElement.clientWidth - width - gap))}px`;
      node.style.top = `${Math.max(gap, Math.min(y, document.documentElement.clientHeight - height - gap))}px`;
    };
    const dismissOutside = event => { if (!node.contains(event.target)) onClose(); };
    place();
    window.addEventListener('resize', place);
    document.addEventListener('scroll', dismissOutside, true);
    node.querySelector('button')?.focus({ preventScroll: true });
    return () => {
      document.removeEventListener('scroll', dismissOutside, true);
      window.removeEventListener('resize', place);
      if (node.matches(':popover-open')) node.hidePopover();
    };
  }, [request, preview]);
  useOverlayDismiss({ open: Boolean(request) && !preview, surface: menu, trigger, returnFocusRef, onClose });
  const choose = item => {
    if (menu.current.matches(':popover-open')) menu.current.hidePopover();
    onClose();
    restoreOverlayFocus(returnFocusRef?.current || trigger.current);
    item.onSelect();
  };
  return <div ref={menu} popover="manual" inert={preview || undefined} data-preview={preview || undefined} className="ui-context-menu" role="menu" aria-label={label} onToggle={event => { if (event.newState === 'closed' && !event.currentTarget.matches(':popover-open')) onClose(); }} onKeyDown={event => {
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault(); const buttons = [...menu.current.querySelectorAll('button:not(:disabled)')]; const index = buttons.indexOf(document.activeElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
      buttons[next]?.focus();
    }
  }}>
    {items.map(item => <Tooltip key={item.label} text={item.title}><Button variant="ghost" role="menuitem" disabled={item.disabled} onClick={() => choose(item)}>{item.icon}{item.label}</Button></Tooltip>)}
  </div>;
}
