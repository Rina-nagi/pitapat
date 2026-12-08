import React from 'react';

function moveTabFocus(event) {
  const list = event.currentTarget;
  const vertical = list.getAttribute('aria-orientation') === 'vertical';
  const [previous, next] = vertical ? ['ArrowUp', 'ArrowDown'] : ['ArrowLeft', 'ArrowRight'];
  if (event.defaultPrevented || ![previous, next, 'Home', 'End'].includes(event.key)) return;
  const tabs = [...list.querySelectorAll('[role=tab]:not([disabled],[aria-disabled=true],[inert])')]
    .filter(tab => tab.closest('[role=tablist]') === list && !tab.closest('[hidden],[inert]'));
  const current = tabs.indexOf(event.target);
  if (current < 0) return;
  event.preventDefault();
  const index = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
    : (current + (event.key === previous ? -1 : 1) + tabs.length) % tabs.length;
  tabs[index].focus();
}

export function tabPanel(idPrefix, id, current) {
  return { id: `${idPrefix}-panel-${id}`, role: 'tabpanel', 'aria-labelledby': `${idPrefix}-tab-${id}`, hidden: current !== id, tabIndex: 0 };
}

export default function TabList({ onKeyDown, ...props }) {
  return <div {...props} role="tablist" onKeyDown={event => { onKeyDown?.(event); moveTabFocus(event); }} />;
}
