import { useEffect, useRef } from 'react';
import { observeInNodeWindow } from './portalResizeObservers.js';
import { isAtBottom, isScrollInBounds, maxScrollTop, visibleRows } from './scrollFollowGeometry.js';

const SCROLL_KEYS = new Set(['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown', ' ']);
const INPUT_TAIL_FRAMES = 3;

function canScrollDirection(node, deltaY) {
  if (!node || !deltaY) return false;
  if (deltaY < 0) return node.scrollTop > 0;
  return maxScrollTop(node) - node.scrollTop > 1;
}

function overInnerScroller(node, target) {
  if (!target || typeof node.contains !== 'function' || !node.contains(target)) return false;
  const view = node.ownerDocument?.defaultView;
  for (let el = target; el && el !== node; el = el.parentElement) {
    if (el.scrollHeight > el.clientHeight && /^(auto|scroll|overlay)$/.test(view?.getComputedStyle(el).overflowY ?? '')) return true;
  }
  return false;
}

function resolveDirection(top, prevTop, max, current) {
  if (top < 0) return 'older';
  if (top > max) return 'newer';
  if (prevTop < 0 || prevTop > max) return current;
  if (top < prevTop - 0.5) return 'older';
  if (top > prevTop + 0.5) return 'newer';
  return current;
}

function hasScrolled(motion, node) {
  return motion.scrolled || (node != null && Math.abs(node.scrollTop - motion.startTop) > 0.5);
}

function cancelIdleCheck(motion) {
  motion.idleGrace = false;
  if (!motion.cancelIdleCheck) return;
  const cancel = motion.cancelIdleCheck;
  motion.cancelIdleCheck = null;
  cancel();
}

function markScrollInput(motion, node) {
  motion.cancelInputTail?.();
  const view = node?.ownerDocument?.defaultView || globalThis;
  if (typeof view?.requestAnimationFrame !== 'function') return;
  motion.inputTail = true;
  let left = INPUT_TAIL_FRAMES;
  let frame = null;
  const step = () => {
    if (left > 0) { left -= 1; frame = view.requestAnimationFrame(step); return; }
    motion.inputTail = false;
    motion.cancelInputTail = null;
  };
  frame = view.requestAnimationFrame(step);
  motion.cancelInputTail = () => { view.cancelAnimationFrame?.(frame); motion.inputTail = false; motion.cancelInputTail = null; };
}

function scheduleIdleCheck(motion, node, onIdleRelease) {
  cancelIdleCheck(motion);
  motion.userActive = false;
  motion.idleGrace = true;
  const view = node?.ownerDocument?.defaultView || globalThis;
  const finish = () => {
    motion.cancelIdleCheck = null;
    motion.idleGrace = false;
    if (motion.userActive || motion.touching || motion.pointerActive || motion.smoothJumping || hasScrolled(motion, node)) return;
    onIdleRelease?.(node);
  };
  if (typeof view?.requestAnimationFrame !== 'function') {
    finish();
    return;
  }
  let frame2 = null;
  const frame1 = view.requestAnimationFrame(() => {
    frame2 = view.requestAnimationFrame(finish);
  });
  motion.cancelIdleCheck = () => {
    view.cancelAnimationFrame?.(frame1);
    if (frame2 != null) view.cancelAnimationFrame?.(frame2);
  };
}

export function createMotionState() {
  return {
    touching: false,
    pointerActive: false,
    userActive: false,
    idleGrace: false,
    scrolled: false,
    smoothJumping: false,
    lastKnownTop: 0,
    lastKnownMax: 0,
    lastKnownHeight: 0,
    direction: null,
    pendingRestore: false,
    pendingStick: false,
    startTop: 0,
    inputTail: false,
    cancelInputTail: null,
    cancelIdleCheck: null,
  };
}

export function useScrollEndListeners(scrollRef, motion, finishMotion, recordStaticPosition, onIdleRelease) {
  const attached = useRef(null);
  const cleanupRef = useRef(null);
  const callbacks = useRef({ finishMotion, recordStaticPosition, onIdleRelease });
  callbacks.current = { finishMotion, recordStaticPosition, onIdleRelease };

  useEffect(() => {
    const node = scrollRef.current;
    if (attached.current === node) return;
    cleanupRef.current?.();
    cleanupRef.current = null;
    attached.current = node;
    if (!node) return;
    const view = node.ownerDocument?.defaultView || globalThis;
    const onScrollEnd = () => {
      if (motion.smoothJumping) {
        cancelIdleCheck(motion);
        motion.smoothJumping = false;
        callbacks.current.recordStaticPosition(node);
        return;
      }
      if (motion.touching || motion.pointerActive || !isScrollInBounds(node)) return;
      if (!motion.userActive && !motion.pendingRestore) return;
      cancelIdleCheck(motion);
      callbacks.current.finishMotion(node);
    };
    const releasePointer = () => {
      if (!motion.pointerActive) return;
      motion.pointerActive = false;
      if (!hasScrolled(motion, node) && !motion.touching) {
        cancelIdleCheck(motion);
        motion.userActive = false;
        callbacks.current.onIdleRelease?.(node);
      }
    };
    node.addEventListener?.('scrollend', onScrollEnd);
    view.addEventListener?.('pointerup', releasePointer);
    view.addEventListener?.('pointercancel', releasePointer);
    cleanupRef.current = () => {
      cancelIdleCheck(motion);
      motion.cancelInputTail?.();
      node.removeEventListener?.('scrollend', onScrollEnd);
      view.removeEventListener?.('pointerup', releasePointer);
      view.removeEventListener?.('pointercancel', releasePointer);
    };
  });

  useEffect(() => () => {
    cleanupRef.current?.();
    cleanupRef.current = null;
    attached.current = null;
  }, []);
}

export function useContainerResize(scrollRef, stickRef, modeRef) {
  const attached = useRef(null);
  const cleanupRef = useRef(null);

  useEffect(() => {
    const node = scrollRef.current;
    if (attached.current === node) return;
    cleanupRef.current?.();
    cleanupRef.current = null;
    attached.current = node;
    if (!node || !node.ownerDocument || typeof ResizeObserver !== 'function') return;
    let height = node.clientHeight;
    cleanupRef.current = observeInNodeWindow(node, view => {
      if (!view?.ResizeObserver) return () => {};
      const cancelFrame = view.cancelAnimationFrame.bind(view);
      let pending = null;
      const observer = new view.ResizeObserver(() => {
        if (node.clientHeight === height) return;
        height = node.clientHeight;
        if (modeRef.current === 'follow') { stickRef.current(); return; }
        if (pending !== null) return;
        pending = view.requestAnimationFrame(() => { pending = null; stickRef.current(); });
      });
      observer.observe(node);
      return () => { observer.disconnect(); if (pending !== null) cancelFrame(pending); };
    });
  });

  useEffect(() => () => {
    cleanupRef.current?.();
    cleanupRef.current = null;
    attached.current = null;
  }, []);
}

export function buildInputHandlers({ scrollRef, motion, modeRef, windowRef, bottomThreshold, setMode, recordStaticPosition, rememberVisibleRows, stickToBottom, onIdleRelease }) {
  const onTouchStart = () => {
    cancelIdleCheck(motion);
    motion.touching = true;
    motion.userActive = true;
    motion.scrolled = false;
    motion.smoothJumping = false;
    motion.startTop = scrollRef.current?.scrollTop ?? motion.lastKnownTop;
  };
  const releaseTouch = touching => {
    motion.touching = touching;
    const node = scrollRef.current;
    if (motion.touching || motion.pointerActive || hasScrolled(motion, node)) return;
    if (!node || maxScrollTop(node) <= 0) {
      cancelIdleCheck(motion);
      motion.userActive = false;
      onIdleRelease?.(node);
      return;
    }
    scheduleIdleCheck(motion, node, onIdleRelease);
  };
  const onTouchEnd = event => releaseTouch((event?.touches?.length ?? 0) > 0);
  const onTouchCancel = () => releaseTouch(false);
  const onPointerDown = event => {
    cancelIdleCheck(motion);
    motion.smoothJumping = false;
    if (event?.target === event?.currentTarget) {
      motion.pointerActive = true;
      motion.userActive = true;
      motion.scrolled = false;
      motion.startTop = scrollRef.current?.scrollTop ?? motion.lastKnownTop;
    }
  };
  const onWheel = event => {
    motion.smoothJumping = false;
    const node = scrollRef.current;
    if (!canScrollDirection(node, event?.deltaY)) return;
    motion.direction = event.deltaY < 0 ? 'older' : 'newer';
    if (!overInnerScroller(node, event.target)) {
      cancelIdleCheck(motion);
      motion.userActive = true;
      markScrollInput(motion, node);
      return;
    }
    if (motion.userActive || motion.touching || motion.pointerActive) return;
    motion.scrolled = false;
    motion.startTop = node.scrollTop;
    scheduleIdleCheck(motion, node, onIdleRelease);
  };
  const onKeyDown = event => {
    if (event?.target !== event?.currentTarget || !SCROLL_KEYS.has(event?.key)) return;
    cancelIdleCheck(motion);
    motion.smoothJumping = false;
    const delta = ['PageUp', 'Home', 'ArrowUp'].includes(event.key) ? -1 : 1;
    if (canScrollDirection(scrollRef.current, delta)) {
      motion.userActive = true;
      markScrollInput(motion, scrollRef.current);
      motion.direction = delta < 0 ? 'older' : 'newer';
    }
  };
  const onScroll = () => {
    const node = scrollRef.current;
    if (!node) return false;
    if (motion.smoothJumping) {
      if (isAtBottom(node, 1)) { motion.smoothJumping = false; recordStaticPosition(node); }
      return false;
    }
    const moved = Math.abs(node.scrollTop - motion.lastKnownTop) > 0.5;
    const lateMoved = moved && (motion.idleGrace || motion.inputTail);
    const humanInput = motion.userActive || motion.touching || motion.pointerActive || lateMoved;
    if (!humanInput) {
      if (modeRef.current === 'follow' && motion.lastKnownHeight > 0 && node.clientHeight !== motion.lastKnownHeight) {
        stickToBottom();
      }
      return false;
    }
    if (lateMoved) motion.userActive = true;
    cancelIdleCheck(motion);
    const top = node.scrollTop;
    const max = maxScrollTop(node);
    motion.scrolled = true;
    motion.direction = resolveDirection(top, motion.lastKnownTop, max, motion.direction);
    recordStaticPosition(node);
    if (isAtBottom(node, bottomThreshold)) {
      if (windowRef.current?.atLatest !== false) setMode('follow');
    } else if (modeRef.current === 'follow' && motion.direction !== 'newer') {
      setMode('reading');
    }
    rememberVisibleRows(node);
    if (max <= 0) {
      motion.userActive = false;
      motion.scrolled = false;
    }
    return true;
  };
  return { onScroll, onTouchStart, onTouchEnd, onTouchCancel, onPointerDown, onWheel, onKeyDown };
}

export function buildBeforeLayout({ scrollRef, motion, modeRef, anchors, anchorSelector, anchorScope, bottomThreshold, setMode, resumeIfLatest, recordStaticPosition }) {
  return () => {
    const node = scrollRef.current;
    if (!node || motion.smoothJumping) return null;
    const top = node.scrollTop;
    if (motion.inputTail && Math.abs(top - motion.lastKnownTop) > 0.5) motion.userActive = true;
    const humanInput = motion.userActive || motion.touching || motion.pointerActive;
    const max = maxScrollTop(node);
    if (!humanInput) {
      if (modeRef.current === 'reading' && anchorSelector && Math.abs(top - motion.lastKnownTop) <= 0.5) {
        const rows = visibleRows(node, anchorSelector);
        if (rows.length) anchors.current = { scope: anchorScope, rows };
      }
      return null;
    }
    if (Math.abs(top - motion.lastKnownTop) <= 0.5) return null;
    const wentUp = top < motion.lastKnownTop && !isAtBottom(node, 1);
    const reachedBottom = isAtBottom(node, bottomThreshold) && max <= motion.lastKnownMax + 1;
    const rows = anchorSelector ? visibleRows(node, anchorSelector) : null;
    return () => {
      recordStaticPosition(node);
      if (wentUp) {
        if (modeRef.current === 'follow') setMode('reading');
        if (rows) anchors.current = { scope: anchorScope, rows };
      } else if (reachedBottom && modeRef.current === 'reading') {
        resumeIfLatest(true);
      } else if (modeRef.current === 'reading' && rows) {
        anchors.current = { scope: anchorScope, rows };
      }
    };
  };
}
