import React, { cloneElement, useCallback, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import './tooltip.css';

const after = (theirs, own) => event => { theirs?.(event); own(event); };
const within = (value, low, high) => Math.max(low, Math.min(value, high));
let hideShown = null;
// 手机页手指模式下 WebKit 会把脚本挪过来的焦点（开关弹层）也算成可见焦点，那时不弹。
export const shownFocus = ':focus-visible:not(:root[data-mobile-input=pointer] *)';

function place(tip, anchor, side) {
  const style = getComputedStyle(tip);
  const edge = parseFloat(style.getPropertyValue('--menu-viewport-gap')), gap = parseFloat(style.getPropertyValue('--tooltip-gap'));
  const { clientWidth, clientHeight } = anchor.ownerDocument.documentElement;
  tip.style.maxWidth = '';
  if (tip.scrollHeight > tip.clientHeight) tip.style.maxWidth = `${clientWidth - edge * 2}px`;
  const box = anchor.getBoundingClientRect(), { width, height } = tip.getBoundingClientRect();
  const below = box.bottom + gap, above = box.top - gap - height;
  const fits = top => top >= edge && top + height <= clientHeight - edge;
  const [first, second] = side === 'above' ? [above, below] : [below, above];
  const top = fits(first) || !fits(second) ? first : second;
  tip.style.left = `${within(box.left + (box.width - width) / 2, edge, clientWidth - width - edge)}px`;
  tip.style.top = `${within(top, edge, clientHeight - height - edge)}px`;
}

export const anchorAttribute = 'data-tooltip-anchor';
const ownArea = (node, anchor) => node?.closest?.(`[${anchorAttribute}]`) === anchor;

function describes(props, text) {
  return !props['aria-describedby'] && !props['aria-description'] && props['aria-label'] !== text;
}

export function useTooltip(side = 'below') {
  const tip = useRef(null);
  const [anchor, setAnchor] = useState(null);
  useLayoutEffect(() => {
    if (!anchor) return;
    const node = tip.current, hide = () => setAnchor(null), host = anchor.ownerDocument, view = host.defaultView;
    hideShown?.();
    hideShown = hide;
    node.showPopover();
    const gone = new view.MutationObserver(() => { if (!anchor.isConnected || !anchor.hasAttribute(anchorAttribute)) hide(); });
    gone.observe(host.body, { childList: true, subtree: true, attributeFilter: [anchorAttribute] });
    host.addEventListener('scroll', hide, true);
    view.addEventListener('resize', hide);
    return () => {
      gone.disconnect();
      host.removeEventListener('scroll', hide, true);
      view.removeEventListener('resize', hide);
      if (hideShown === hide) hideShown = null;
      if (node.matches(':popover-open')) node.hidePopover();
    };
  }, [anchor, side]);
  useLayoutEffect(() => { if (anchor) place(tip.current, anchor, side); });
  const show = useCallback(node => setAnchor(node), []), hide = useCallback(() => setAnchor(null), []);
  return {
    show, hide,
    anchorProps: (props, text) => ({
      'aria-description': describes(props, text) ? text : props['aria-description'],
      [anchorAttribute]: '',
      onPointerOver: after(props.onPointerOver, event => {
        const anchor = event.currentTarget;
        if (event.pointerType !== 'touch' && ownArea(event.target, anchor) && !ownArea(event.relatedTarget, anchor)) show(anchor);
      }),
      onPointerLeave: after(props.onPointerLeave, hide),
      onPointerDown: after(props.onPointerDown, hide),
      onFocus: after(props.onFocus, event => { if (event.target.matches(shownFocus)) show(event.currentTarget); }),
      onBlur: after(props.onBlur, hide),
      onKeyDown: after(props.onKeyDown, event => { if (event.key === 'Escape') hide(); }),
    }),
    tip: text => anchor && createPortal(<span ref={tip} popover="manual" role="tooltip" className="ui-tooltip">{text}</span>, anchor.ownerDocument.body),
  };
}

export default function Tooltip({ children, text = children.props['aria-label'], side = 'below' }) {
  const tooltip = useTooltip(side), { hide } = tooltip;
  useLayoutEffect(() => { if (!text) hide(); }, [text, hide]);
  return <>
    {text ? cloneElement(children, tooltip.anchorProps(children.props, text)) : children}
    {tooltip.tip(text)}
  </>;
}
