import { useCallback, useEffect, useRef, useState } from 'react';
import { clampBrowserWidth, draggedBrowserWidth } from './sidePanelLayout.js';

export default function useBrowserDivider({ room, width, onWidth }) {
  const divider = useRef(null), drag = useRef(null), [resizing, setResizing] = useState(false);
  const end = useCallback(() => {
    const current = drag.current;
    drag.current = null; setResizing(false);
    if (current && divider.current?.hasPointerCapture?.(current.pointerId)) divider.current.releasePointerCapture(current.pointerId);
  }, []);
  useEffect(() => {
    const key = event => { if (event.key === 'Escape') end(); };
    window.addEventListener('blur', end); window.addEventListener('keydown', key);
    return () => { window.removeEventListener('blur', end); window.removeEventListener('keydown', key); end(); };
  }, [end]);
  const start = event => {
    drag.current = { pointerId: event.pointerId, clientX: event.clientX, width: clampBrowserWidth(width, room.current.clientWidth) };
    setResizing(true); divider.current.setPointerCapture?.(event.pointerId);
  };
  const move = event => {
    const current = drag.current, node = room.current;
    if (current && node) onWidth(draggedBrowserWidth(current, event.clientX), node.clientWidth);
  };
  return { divider, resizing, end, handlers: { onPointerDown: start, onPointerMove: move, onPointerUp: end, onPointerCancel: end, onLostPointerCapture: end } };
}
