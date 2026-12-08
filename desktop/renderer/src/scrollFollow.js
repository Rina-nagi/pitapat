import { useLayoutEffect, useRef, useState } from 'react';
import { useOutputMessageWindow } from './messageWindow.js';
export { readRemembered, rememberKey, useReadPosition, writeRemembered } from './readPositionMemory.js';
import { isAtBottom, maxScrollTop, restoreOutputPosition, restoreRow, saveOutputPosition, useOutputReadingTail, visibleRows } from './scrollFollowGeometry.js';
import { buildBeforeLayout, buildInputHandlers, createMotionState, useContainerResize, useScrollEndListeners } from './scrollMotion.js';

export const BOTTOM_THRESHOLD = 80;
const CHAT_BOTTOM_THRESHOLD = 1;

function countAfterBoundary(items, idOf, ownOf, boundary) {
  let past = false;
  let fresh = 0;
  const counted = new Set();
  for (const item of items) {
    const id = idOf(item);
    if (id == null) continue;
    if (id === boundary) { past = true; fresh = 0; counted.clear(); continue; }
    if (past && !ownOf(item) && !counted.has(id)) { counted.add(id); fresh += 1; }
  }
  return past ? fresh : null;
}

function countFreshTail(items, seen, prevLastId, idOf, ownOf, reading) {
  let fresh = 0;
  let tail = false;
  for (const item of items) {
    const id = idOf(item);
    if (id == null) continue;
    if (!tail && prevLastId != null && id === prevLastId) tail = true;
    const isNew = !seen.has(id);
    seen.add(id);
    if (isNew && tail && reading && !ownOf(item)) fresh += 1;
  }
  return fresh;
}

function sameRendered(previous, current) {
  if (!previous || previous.length !== current.length) return false;
  for (let index = 0; index < current.length; index++) {
    if (previous[index] !== current[index]) return false;
  }
  return true;
}

function useItemSync({ scrollRef, windowRef, frame, seen, anchors, motion, modeRef, items, idOf, ownOf, anchorSelector, anchorScope, isUserActive, applyReadingRestore, stickToBottom, setNewCount, recordStaticPosition, rememberVisibleRows }) {
  useLayoutEffect(() => {
    const node = scrollRef.current;
    const prev = frame.current;
    const rendered = windowRef.current?.messages ?? items;
    const firstId = rendered.length ? idOf(rendered[0]) : null;
    const lastId = items.length ? idOf(items[items.length - 1]) : null;
    const unchanged = prev.node === node && prev.scope === anchorScope && prev.count === items.length
      && prev.firstId === firstId && prev.lastId === lastId
      && sameRendered(prev.rendered, rendered);
    if (unchanged) return;
    const fresh = countFreshTail(items, seen.current, prev.lastId, idOf, ownOf, modeRef.current === 'reading');
    if (node && modeRef.current === 'reading') {
      const savedRows = anchorSelector && anchors.current.scope === anchorScope ? anchors.current.rows : null;
      if (savedRows?.length) {
        if (isUserActive()) motion.pendingRestore = true;
        else applyReadingRestore(node, savedRows);
      }
    }
    if (modeRef.current === 'follow') {
      if (!isUserActive()) stickToBottom();
      else motion.pendingStick = true;
    } else if (fresh) {
      setNewCount(count => count + fresh);
    }
    if (node) {
      recordStaticPosition(node);
      if (!isUserActive()) rememberVisibleRows(node);
    }
    frame.current = { node, firstId, lastId, rendered, count: items.length, scope: anchorScope };
  });
}

export default function useScrollFollow(options) {
  return useFollow(options);
}

export function useChatScrollFollow({ group, bottomThreshold = CHAT_BOTTOM_THRESHOLD, ...options } = {}) {
  return useFollow({ ...options, bottomThreshold });
}

function useFollow({ items = [], idOf = item => item?.timelineSegment?.sourceId ?? item?.id, ownOf = () => false, stickDeps = [], anchorSelector = '[data-chat-message-id]', anchorScope, bottomThreshold = BOTTOM_THRESHOLD, resetOnAnchorLoss = false } = {}) {
  const scrollRef = useRef(null), windowRef = useRef(null), settledHandler = useRef(null), seen = useRef(new Set());
  const [mode, setModeState] = useState('follow');
  const modeRef = useRef('follow'), followRef = useRef(true);
  const [newCount, setNewCount] = useState(0);
  const frame = useRef({ firstId: null, lastId: null, rendered: null, count: 0, scope: anchorScope });
  const anchors = useRef({ scope: anchorScope, rows: [] });
  const readingTail = useOutputReadingTail(resetOnAnchorLoss);
  const motion = useRef(null);
  if (!motion.current) motion.current = createMotionState();
  const state = motion.current;

  const isUserActive = () => state.touching || state.pointerActive || state.userActive || state.idleGrace;
  const isReleaseSettling = () => state.idleGrace;
  const hasScrolledDuringInput = () => state.scrolled;
  const rememberVisibleRows = node => {
    if (node && anchorSelector) anchors.current = { scope: anchorScope, rows: modeRef.current === 'follow' ? [] : visibleRows(node, anchorSelector) };
  };
  const setMode = next => {
    const following = next === 'follow';
    modeRef.current = next;
    followRef.current = following;
    setModeState(next);
    if (following) { state.pendingRestore = false; state.pendingStick = false; readingTail.clear(scrollRef.current); setNewCount(0); }
    else state.pendingStick = false;
  };
  const resumeIfLatest = value => setMode(value && windowRef.current?.atLatest !== false ? 'follow' : 'reading');
  const recordStaticPosition = node => { if (node) { state.lastKnownTop = node.scrollTop; state.lastKnownMax = maxScrollTop(node); state.lastKnownHeight = node.clientHeight; } };
  const stickToBottom = () => {
    const node = scrollRef.current;
    state.pendingStick = false;
    if (!node) return;
    if (isAtBottom(node, 1)) { recordStaticPosition(node); return; }
    node.scrollTop = node.scrollHeight;
    recordStaticPosition(node);
  };
  const applyReadingRestore = (node, rows) => {
    const written = readingTail.restoreRows(node, rows);
    if (written !== null) recordStaticPosition(node);
    return written;
  };
  const stickIfFollowing = () => {
    const node = scrollRef.current;
    if (!node) return;
    if (modeRef.current === 'follow') {
      if (!isUserActive()) stickToBottom();
      else state.pendingStick = true;
      return;
    }
    if (!isUserActive() && readingTail.hasRoom()) { applyReadingRestore(node, anchors.current.rows); rememberVisibleRows(node); }
  };
  const stickRef = useRef(stickIfFollowing);
  stickRef.current = stickIfFollowing;
  const finishMotion = node => {
    const direction = state.direction;
    state.userActive = false; state.scrolled = false; state.smoothJumping = false; state.direction = null;
    recordStaticPosition(node);
    if (modeRef.current === 'reading' && isAtBottom(node, bottomThreshold) && windowRef.current?.atLatest !== false) {
      setMode('follow');
      stickToBottom();
      return;
    }
    if (modeRef.current === 'follow') { stickToBottom(); return; }
    if (state.pendingRestore) { state.pendingRestore = false; applyReadingRestore(node, anchors.current.rows); }
    rememberVisibleRows(node);
    settledHandler.current?.(node, direction);
  };
  const onIdleRelease = node => {
    if (!node) return;
    if (modeRef.current === 'follow') {
      if (state.pendingStick) stickToBottom();
      return;
    }
    if (!state.pendingRestore) return;
    state.pendingRestore = false;
    applyReadingRestore(node, anchors.current.rows);
    if (isAtBottom(node, bottomThreshold) && windowRef.current?.atLatest !== false) { setMode('follow'); stickToBottom(); return; }
    rememberVisibleRows(node);
  };
  const inputs = buildInputHandlers({ scrollRef, motion: state, modeRef, windowRef, bottomThreshold, setMode, recordStaticPosition, rememberVisibleRows, stickToBottom, onIdleRelease });
  const captureBeforeLayout = buildBeforeLayout({ scrollRef, motion: state, modeRef, anchors, anchorSelector, anchorScope, bottomThreshold, setMode, resumeIfLatest, recordStaticPosition });

  useScrollEndListeners(scrollRef, state, finishMotion, recordStaticPosition, onIdleRelease);
  useItemSync({ scrollRef, windowRef, frame, seen, anchors, motion: state, modeRef, items, idOf, ownOf, anchorSelector, anchorScope, isUserActive, applyReadingRestore, stickToBottom, setNewCount, recordStaticPosition, rememberVisibleRows });
  useLayoutEffect(() => { stickRef.current(); }, stickDeps);
  useContainerResize(scrollRef, stickRef, modeRef);

  const onMediaLoad = () => {
    const node = scrollRef.current;
    if (!node) return;
    if (modeRef.current === 'follow') {
      if (!isUserActive()) stickToBottom();
      else state.pendingStick = true;
      return;
    }
    if (isUserActive()) { state.pendingRestore = true; return; }
    if (anchorSelector) applyReadingRestore(node, anchors.current.rows);
    rememberVisibleRows(node);
  };
  const onProcessLayout = () => {
    const node = scrollRef.current;
    if (!node) return;
    if (!isAtBottom(node, 1) && modeRef.current === 'follow') setMode('reading');
    recordStaticPosition(node);
    rememberVisibleRows(node);
  };
  const captureReadingAnchors = () => {
    const node = scrollRef.current;
    if (!node) return;
    recordStaticPosition(node);
    rememberVisibleRows(node);
  };
  const jumpToLatest = () => {
    const node = scrollRef.current;
    if (!node) return;
    windowRef.current?.latest();
    state.userActive = false;
    state.pointerActive = false;
    state.scrolled = false;
    setMode('follow');
    const reduce = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduce) { stickToBottom(); return; }
    state.smoothJumping = true;
    node.scrollTo({ top: node.scrollHeight, behavior: 'smooth' });
  };
  const resetToBottom = () => {
    windowRef.current?.latest();
    state.userActive = false; state.scrolled = false; state.smoothJumping = false;
    setMode('follow');
    stickToBottom();
  };
  const restore = (anchorItem, el, off, lastItem = null) => {
    const node = scrollRef.current;
    setMode('reading');
    for (const item of items) { const id = idOf(item); if (id != null) seen.current.add(id); }
    const fresh = (lastItem ? countAfterBoundary(items, idOf, ownOf, idOf(lastItem)) : null)
      ?? countAfterBoundary(items, idOf, ownOf, idOf(anchorItem)) ?? 0;
    setNewCount(fresh);
    if (!node || !el) return;
    restoreRow(node, el, off);
    recordStaticPosition(node);
    if (anchorSelector) anchors.current = { scope: anchorScope, rows: [{ row: el, offset: off }] };
  };
  const runProgramScroll = action => {
    const node = scrollRef.current;
    if (!node) return;
    action(node);
    recordStaticPosition(node);
    rememberVisibleRows(node);
  };

  return {
    scrollRef, mode, atBottom: mode === 'follow', newCount, ...inputs,
    onMediaLoad, onProcessLayout, captureReadingAnchors, isUserActive, isReleaseSettling, hasScrolledDuringInput, runProgramScroll,
    setSettledHandler: fn => { settledHandler.current = fn; },
    preservePrepend: readingTail.preservePrepend, captureBeforeLayout, stickIfFollowing,
    jumpToLatest, resetToBottom, restore, pause: () => setMode('reading'), resumeIfLatest, followRef, windowRef,
  };
}

export function useOutputPosition(follow, position, ready = true) {
  useLayoutEffect(() => {
    const node = follow.scrollRef.current;
    if (!node || !position || !ready) return;
    if (position.following === false) follow.pause();
    if (follow.runProgramScroll) follow.runProgramScroll(target => restoreOutputPosition(target, position));
    else restoreOutputPosition(node, position);
    return () => saveOutputPosition(node, position, follow.followRef.current);
  }, [position, ready]);
}

export function useWindowedOutputPosition(follow, position, messages) {
  const window = useOutputMessageWindow(follow, position, messages);
  follow.windowRef.current = window;
  useOutputPosition(follow, position, messages.length > 0);
  return window;
}
