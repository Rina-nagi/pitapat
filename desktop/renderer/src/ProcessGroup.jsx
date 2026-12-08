import React, { useLayoutEffect, useRef, useState } from 'react';
import { CaretRightIcon } from '@phosphor-icons/react/dist/csr/CaretRight';
import { elapsed } from './timeText.js';

export const PROCESS_MOTION_MS = 180;

export default function ProcessGroup({ items, completed, status, renderItem }) {
  const [open, setOpen] = useState(false), [action, setAction] = useState(0);
  const running = items.findLast(item => item.status === 'running');
  const current = running || items.findLast(item => item.type !== 'background-action') || items.at(-1);
  const tools = items.filter(item => item.type === 'tool');
  const thoughts = items.filter(item => item.type === 'thought');
  const thoughtMs = thoughts.reduce((total, item) => total + (Number.isFinite(item.durationMs) ? item.durationMs : 0), 0);
  const rollup = !running && tools.length > 1 && !items.some(item => item.status === 'incomplete' || item.kind === 'error' || item.kind === 'process-error')
    && (completed || tools.every(item => item.status === 'done' || item.status === 'error'));
  const summary = rollup
    ? <span className="process-summary"><span className="trace-indicator process-summary-mark process-rollup-mark" aria-hidden="true"><CaretRightIcon size="1em" weight="light" /></span><span className="trace-title">Used {tools.length} tools{thoughts.length > 0 && ` · Thought for ${elapsed(thoughtMs)}`}</span>{tools.some(item => item.status === 'error') && <span className="trace-outcome">Some failed</span>}</span>
    : current ? renderItem(current, { summary: true }) : null;
  const [toolOpen, setToolOpen] = useState({});
  const render = item => renderItem(item, {
    open: toolOpen[item.id] === true,
    onOpenChange: value => setToolOpen(current => current[item.id] === value ? current : { ...current, [item.id]: value }),
  });
  const root = useRef(null), intent = useRef(null), active = useRef(null);
  useLayoutEffect(() => {
    const target = intent.current; intent.current = null;
    if (target === null || !root.current) return;
    const notify = () => root.current?.dispatchEvent(new CustomEvent('process-layout', { bubbles: true }));
    const rows = [...root.current.querySelectorAll('.turn-process-items>.turn-process-item')];
    if (matchMedia('(prefers-reduced-motion: reduce)').matches || !root.current.animate || !rows.length) {
      if (!target) setOpen(false);
      requestAnimationFrame(notify); return;
    }
    const animations = rows.map(node => {
      const height = node.getBoundingClientRect().height;
      node.style.overflow = 'hidden';
      return node.animate(target ? [{ height: '0px', opacity: 0 }, { height: `${height}px`, opacity: 1 }] : [{ height: `${height}px`, opacity: 1 }, { height: '0px', opacity: 0 }], { duration: PROCESS_MOTION_MS, easing: 'ease-out', fill: 'both' });
    });
    const run = { target, animations }; active.current = run;
    const clear = () => { animations.forEach(animation => animation.cancel()); rows.forEach(node => node.style.removeProperty('overflow')); };
    Promise.all(animations.map(animation => animation.finished)).then(() => {
      if (active.current !== run) return;
      if (!target) { setOpen(false); return; }
      active.current = null; clear();
      requestAnimationFrame(notify);
    }, () => {});
    return () => {
      clear();
      if (active.current !== run) return;
      active.current = null;
      if (intent.current === null) {
        if (!target) setOpen(false);
        requestAnimationFrame(notify);
      }
    };
  }, [action, open]);
  const toggle = event => {
    event.preventDefault();
    const target = !(active.current?.target ?? open);
    intent.current = target;
    if (target) setOpen(true);
    setAction(value => value + 1);
  };
  return <div ref={root} className="turn-process-group"><details open={open} onToggle={event => { if (!active.current && intent.current === null) setOpen(event.currentTarget.open); }}>
    <summary className="turn-process-summary" onClick={toggle}>{status || summary}</summary>
    {open && <div className="turn-process-items">{items.map(item => <div className="turn-process-item" key={item.id}>{render(item)}</div>)}</div>}
  </details></div>;
}
