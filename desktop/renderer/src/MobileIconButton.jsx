import React, { useEffect, useRef } from 'react';
import IconButton from './IconButton.jsx';
import { useTooltip } from './Tooltip.jsx';
import './mobile-icon-button.css';

export default function MobileIconButton({ label, caption, children, className = '', onClick, type = 'button', ...props }) {
  const timer = useRef(null), held = useRef(false), tooltip = useTooltip('above');
  const hover = tooltip.anchorProps(props, label);
  const clear = () => { clearTimeout(timer.current); timer.current = null; };
  useEffect(() => () => clear(), []);
  return <span className="mobile-icon-anchor" data-caption={caption ? true : undefined}>
    <IconButton {...props} {...hover} type={type} className={`mobile-icon-button ${className}`} aria-label={label}
      onPointerDown={event => {
        const button = event.currentTarget;
        clear(); held.current = false; hover.onPointerDown(event);
        if (event.pointerType === 'touch' && !props.disabled) timer.current = setTimeout(() => { held.current = true; tooltip.show(button); }, 500);
      }}
      onPointerUp={clear} onPointerCancel={() => { clear(); held.current = false; tooltip.hide(); }}
      onPointerLeave={event => { clear(); hover.onPointerLeave(event); }}
      onClick={event => { if (held.current) { event.preventDefault(); held.current = false; return; } tooltip.hide(); onClick?.(event); }}>
      {children}
    </IconButton>
    {caption && <span className="mobile-icon-caption" aria-hidden="true">{caption}</span>}
    {tooltip.tip(label)}
  </span>;
}
