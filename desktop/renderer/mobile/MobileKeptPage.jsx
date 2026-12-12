import React, { useLayoutEffect, useRef } from 'react';
import useKeptScroll from './useKeptScroll.js';

// 底栏页签互切不重挂，滚动位置原样带到下一个页签：切过去那一刻就把眼前的位置记到它名下。
export default function MobileKeptPage({ tops, id, under, className, children }) {
  const kept = useKeptScroll(tops, id, under), shownId = useRef(id);
  useLayoutEffect(() => {
    if (shownId.current === id) return;
    shownId.current = id;
    if (!under && kept.scroller.current) tops.set(id, kept.scroller.current.scrollTop);
  }, [id]);
  return <div ref={kept.scroller} className={className ? `mobile-page ${className}` : 'mobile-page'} onScroll={kept.onScroll}>{children}</div>;
}
