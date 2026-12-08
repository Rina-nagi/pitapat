import React, { useLayoutEffect, useRef } from 'react';

export default function SidebarSlot({ target, deviceId, active }) {
  const slot = useRef(null);
  useLayoutEffect(() => {
    if (!active) return;
    const container = slot.current;
    if (target.isConnected) container.moveBefore(target, null);
    else container.appendChild(target);
  }, [target, active]);
  useLayoutEffect(() => {
    const container = slot.current;
    return () => { if (target.parentNode === container) container.removeChild(target); };
  }, [target]);
  return <div ref={slot} data-sidebar-slot={deviceId} />;
}
