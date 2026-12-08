import React from 'react';
import useScrollFollow from './scrollFollow.js';

export default function LiveOutput({ text }) {
  const rows = (text || '').split('\n');
  if (rows.at(-1) === '') rows.pop();
  const start = Math.max(0, rows.length - 6);
  const items = rows.slice(start).map((line, index) => ({ id: start + index, line }));
  const follow = useScrollFollow({ items, anchorSelector: '[data-live-row]', bottomThreshold: 1 });
  if (!text) return null;
  return <pre ref={follow.scrollRef} className="activity-live-output" aria-label="Live output" onScroll={follow.onScroll} onWheel={follow.onWheel} onTouchStart={follow.onTouchStart} onTouchEnd={follow.onTouchEnd} onTouchCancel={follow.onTouchCancel} onPointerDown={follow.onPointerDown} onKeyDown={follow.onKeyDown} style={{ overflowAnchor: 'none' }}>{items.map(({ id, line }, index) => <React.Fragment key={id}>{index > 0 && '\n'}<span data-live-row="">{line}</span></React.Fragment>)}</pre>;
}
