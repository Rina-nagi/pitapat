import { useEffect, useRef } from 'react';

// 左边缘右滑返回：只认从左边缘一窄条（EDGE 宽）起手、横向为主的单指划。
// 划过 1/3 屏宽或甩得够快 ⇒ 松手调 onCommit(dx)；没过线 ⇒ onCancel(dx) 弹回。
// 跟手的挪动归调用方（onMove）。这些情况一律不碰：竖着为主、边缘以外起手、模态/待办开着、正在选字、最外层、多指、touchcancel。
// 例外：手指落在标了 data-edge-swipe-back 的那一层自己的根对话框上，算这一层的返回；它上面再开的确认框、编辑器照挡。
// 划的途中又开了起手时没有的对话框（比如回前台才取到的配对提示），它就是新的最上层，整个手势撤销。
// 手势生命周期（rev1 B2）：准入不只在 touchstart 验一次——划的中途加第二指、或划着划着出现了选区，整个手势撤销（active 过就调 onCancel 复位）。
export const EDGE = 20;
const PASS_DISTANCE = () => window.innerWidth / 3;
const PASS_VELOCITY = 0.5;

function backLayerRoot(target) {
  const dialog = target?.closest?.('dialog');
  const layer = dialog?.parentElement;
  return !!layer?.hasAttribute('data-edge-swipe-back') && layer.firstElementChild === dialog;
}

function blocked(target) {
  if (document.querySelector('dialog[open]') && !backLayerRoot(target)) return true;
  if (document.querySelector('.todo-panel-anchor [aria-expanded="true"]')) return true;
  if (document.querySelector('.ui-context-menu')) return true;
  const selection = typeof window !== 'undefined' && window.getSelection ? window.getSelection() : null;
  if (selection && !selection.isCollapsed && String(selection).length > 0) return true;   // 正在选字
  return false;
}

const openDialogs = () => new Set(document.querySelectorAll('dialog[open]'));
const gestureBlocked = g => blocked(g.target) || [...openDialogs()].some(dialog => !g.dialogs.has(dialog));

export default function useEdgeSwipe(shellRef, { canBack, onMove, onCommit, onCancel }) {
  const gesture = useRef(null);
  const flags = useRef({});
  flags.current = { canBack, onMove, onCommit, onCancel };

  useEffect(() => {
    const shell = shellRef.current;
    if (!shell) return;

    const kill = () => {   // 撤销整个手势并清场（多指闯入、中途出现选区、touchcancel）
      const g = gesture.current;
      gesture.current = null;
      if (g?.active && !g.dead) flags.current.onCancel?.(g.dx);
    };
    const start = event => {
      if (gesture.current || event.touches.length !== 1) { if (gesture.current) kill(); return; }   // 已有手势时加指 ⇒ 撤销
      if (blocked(event.target) || !flags.current.canBack()) return;
      const touch = event.touches[0];
      if (touch.clientX > EDGE) return;
      gesture.current = { target: event.target, dialogs: openDialogs(), x: touch.clientX, y: touch.clientY, t: Date.now(), dx: 0, active: false, dead: false };
    };
    const move = event => {
      const g = gesture.current;
      if (!g || g.dead) return;
      if (event.touches.length > 1 || gestureBlocked(g)) { kill(); return; }   // 中途多指、中途出现选区或新对话框 ⇒ 撤销
      const touch = event.touches[0];
      if (!touch) return;
      const dx = touch.clientX - g.x, dy = touch.clientY - g.y;
      if (!g.active) {
        if (Math.abs(dy) > Math.abs(dx) && Math.abs(dy) > 12) { g.dead = true; return; }
        if (dx > 12 && Math.abs(dx) > Math.abs(dy)) g.active = true;
        else return;
      }
      g.dx = Math.max(0, dx);
      flags.current.onMove?.(g.dx);
      if (event.cancelable) event.preventDefault();
    };
    const end = event => {
      const g = gesture.current;
      if (!g || g.dead) { gesture.current = null; return; }
      if (gestureBlocked(g)) { kill(); return; }
      if (!g.active) { gesture.current = null; return; }
      const dt = Math.max(1, Date.now() - g.t);
      const pass = g.dx > PASS_DISTANCE() || g.dx / dt > PASS_VELOCITY;
      gesture.current = null;
      if (pass) flags.current.onCommit?.(g.dx);
      else flags.current.onCancel?.(g.dx);
    };

    // 选区或菜单出现就交出本次触摸，随后收起也不重新认领。
    const selectionChanged = () => { if (gesture.current && gestureBlocked(gesture.current)) kill(); };
    document.addEventListener('selectionchange', selectionChanged);
    const ownerWatch = new MutationObserver(() => { if (gesture.current && shell.querySelector('.ui-context-menu')) kill(); });
    ownerWatch.observe(shell, { childList: true, subtree: true });

    shell.addEventListener('touchstart', start, { passive: true });
    shell.addEventListener('touchmove', move, { passive: false });
    shell.addEventListener('touchend', end);
    shell.addEventListener('touchcancel', kill);
    return () => {
      ownerWatch.disconnect();
      document.removeEventListener('selectionchange', selectionChanged);
      shell.removeEventListener('touchstart', start);
      shell.removeEventListener('touchmove', move);
      shell.removeEventListener('touchend', end);
      shell.removeEventListener('touchcancel', kill);
    };
  }, [shellRef]);
}
