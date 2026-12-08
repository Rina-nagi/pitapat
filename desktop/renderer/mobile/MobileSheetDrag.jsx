import React, { useEffect, useRef } from 'react';
import { canAnimate, playTransition, sheetBackFrom, sheetOutFrom } from './pageTransition.js';

const START = 12;
const PASS_SHARE = 1 / 4;
const PASS_VELOCITY = 0.5;

function scrolledAbove(target, sheet) {
  for (let node = target; node && node !== sheet; node = node.parentElement) {
    if (node.scrollTop > 0 && /auto|scroll/.test(getComputedStyle(node).overflowY)) return true;
  }
  return false;
}

const selecting = () => { const selection = window.getSelection?.(); return !!selection && !selection.isCollapsed && String(selection).length > 0; };

// 关走面板自己的关闭钮：「保存中不能关」只在面板里判一份，钮是灰的就弹回。
export default function MobileSheetDrag({ children }) {
  const layer = useRef(null);
  useEffect(() => {
    const root = layer.current;
    let gesture = null, settling = null;
    const sheetOf = target => { const dialog = target?.closest?.('dialog'); return dialog && dialog.parentElement === root && dialog === root.firstElementChild ? dialog : null; };
    const place = (sheet, y) => { sheet.style.transform = y ? `translateY(${y}px)` : ''; };
    const settle = (sheet, kind, keyframes, done) => {
      if (!canAnimate()) { done(); return; }
      const stop = playTransition(sheet, keyframes, () => { settling = null; done(); });
      settling = { kind, stop, finish: () => { stop(); settling = null; done(); } };
    };
    const snapBack = g => { if (g.active) settle(g.sheet, 'back', sheetBackFrom(g.dy), () => place(g.sheet, 0)); };
    const close = g => {
      const button = g.sheet.querySelector('.ui-dialog-heading .close-button');
      if (!button || button.disabled) { snapBack(g); return; }
      settle(g.sheet, 'out', sheetOutFrom(g.dy), () => { if (button.disabled) { place(g.sheet, 0); return; } g.sheet.style.transform = 'translateY(100%)'; button.click(); });
    };
    const kill = () => { const g = gesture; gesture = null; if (g) snapBack(g); };

    const start = event => {
      if (gesture) { kill(); return; }
      const sheet = sheetOf(event.target);
      if (settling?.kind === 'out' || event.touches.length !== 1 || !sheet || selecting() || scrolledAbove(event.target, sheet)) return;
      settling?.finish();
      const touch = event.touches[0];
      gesture = { sheet, x: touch.clientX, y: touch.clientY, t: Date.now(), dy: 0, active: false, dead: false };
    };
    const move = event => {
      const g = gesture;
      if (!g || g.dead) return;
      if (event.touches.length > 1 || selecting()) { kill(); return; }
      const touch = event.touches[0];
      const dx = touch.clientX - g.x, dy = touch.clientY - g.y;
      if (!g.active) {
        if (dy > START && dy > Math.abs(dx)) g.active = true;
        else { if (Math.abs(dx) > START || dy < -START) g.dead = true; return; }
      }
      g.dy = Math.max(0, dy);
      if (canAnimate()) place(g.sheet, g.dy);
      if (event.cancelable) event.preventDefault();
    };
    const end = () => {
      const g = gesture;
      gesture = null;
      if (!g || !g.active) return;
      const pass = g.dy > g.sheet.offsetHeight * PASS_SHARE || g.dy / Math.max(1, Date.now() - g.t) > PASS_VELOCITY;
      if (pass) close(g); else snapBack(g);
    };

    root.addEventListener('touchstart', start, { passive: true });
    root.addEventListener('touchmove', move, { passive: false });
    root.addEventListener('touchend', end);
    root.addEventListener('touchcancel', kill);
    const selectionChanged = () => { if (gesture && selecting()) kill(); };
    document.addEventListener('selectionchange', selectionChanged);
    return () => {
      settling?.stop();
      document.removeEventListener('selectionchange', selectionChanged);
      root.removeEventListener('touchstart', start);
      root.removeEventListener('touchmove', move);
      root.removeEventListener('touchend', end);
      root.removeEventListener('touchcancel', kill);
    };
  }, []);
  return <div ref={layer} className="mobile-sheet-drag">{children}</div>;
}
