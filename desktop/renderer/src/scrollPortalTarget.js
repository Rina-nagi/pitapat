import { useEffect, useRef, useState } from 'react';

const SCROLL_INPUTS = { wheel: 'onWheel', touchstart: 'onTouchStart', touchend: 'onTouchEnd', touchcancel: 'onTouchCancel' };

export function useScrollPortalTarget(follow) {
  const [target, setTarget] = useState(null);
  const latest = useRef(follow);
  latest.current = follow;
  useEffect(() => {
    if (!target) return;
    const observer = new ResizeObserver(() => latest.current.stickIfFollowing());
    observer.observe(target);
    const listeners = Object.entries(SCROLL_INPUTS).map(([type, handler]) => [type, event => latest.current[handler]?.(event)]);
    for (const [type, listener] of listeners) target.addEventListener(type, listener, { passive: true });
    return () => {
      observer.disconnect();
      for (const [type, listener] of listeners) target.removeEventListener(type, listener);
    };
  }, [target]);
  return [target, setTarget];
}
