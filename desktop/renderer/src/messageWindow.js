import { useLayoutEffect, useRef, useState } from 'react';
import { isComposing } from './imeComposition.js';
import { findAnchor, isAtBottom, maxScrollTop, visibleRows } from './scrollFollowGeometry.js';

export const PAGE = 50;
export const READING_LIMIT = 150;
export const FOLLOW_LIMIT = 100;
export const EDGE = 160;
export const PREFETCH_SCREENS = 3;

function groupStart(messages, index) {
  const event = messages[index]?.backgroundTask;
  if (event?.action !== 'started') return index;
  while (index > 0 && messages[index - 1]?.backgroundTask?.action === 'started' && messages[index - 1].backgroundTask.sessionId === event.sessionId) {
    index--;
  }
  return index;
}

function bounds(messages, start, end) {
  return { first: messages[start]?.id ?? null, last: end === messages.length ? null : messages[end - 1]?.id ?? null };
}

function resolveWindow(messages, span, following, saved, rowIdOf, pendingOlder, visible, userActive) {
  const anchor = saved && findAnchor(messages, rowIdOf, saved.id, saved.seg);
  let start = messages.findIndex(message => message.id === span.first);
  let end = span.last == null ? messages.length : messages.findIndex(message => message.id === span.last) + 1;
  if (anchor && !(saved.bottom && anchor === messages.at(-1))) {
    start = Math.max(0, messages.indexOf(anchor) - PAGE / 2);
    end = Math.min(messages.length, start + PAGE);
  } else if (start < 0 || end === 0) {
    end = messages.length;
    start = Math.max(0, visible ? visible.first - PAGE / 2 : end - PAGE);
    if (visible) end = Math.min(end, Math.max(start + PAGE, visible.last + 1));
  } else if (pendingOlder != null && messages[0]?.id !== pendingOlder && !userActive) {
    start = Math.max(0, start - PAGE);
    end = Math.min(end, start + READING_LIMIT);
  } else if (following) {
    end = messages.length;
    if (end - start > FOLLOW_LIMIT && !userActive) start = Math.max(0, end - PAGE);
  } else if (span.last == null && !userActive) {
    end = Math.min(end, Math.max(start + READING_LIMIT, (visible?.last ?? start) + 1));
  }
  return { start: groupStart(messages, start), end };
}

function visibleRange(node, messages, domIdOf, rowAttribute) {
  const ids = new Set(visibleRows(node, `[${rowAttribute}]`).map(({ row }) => row.getAttribute(rowAttribute)));
  const indices = messages.flatMap((message, index) => ids.has(String(domIdOf(message))) ? [index] : []);
  return indices.length ? { first: indices[0], last: indices.at(-1) } : null;
}

export default function useMessageWindow({ enabled, messages, follow, saved, rowIdOf, domIdOf, rowAttribute }) {
  const [span, setSpan] = useState({ first: null, last: null });
  const pendingOlder = useRef(null);
  const userActive = follow.isUserActive ? follow.isUserActive() : false;
  const visible = enabled && follow.scrollRef.current && !follow.followRef.current
    ? visibleRange(follow.scrollRef.current, messages, domIdOf, rowAttribute)
    : null;
  const { start, end } = enabled
    ? resolveWindow(messages, span, follow.followRef.current, saved, rowIdOf, pendingOlder.current, visible, userActive)
    : { start: 0, end: messages.length };
  const selected = messages.slice(start, end);
  const { first, last } = bounds(messages, start, end);

  useLayoutEffect(() => {
    if (!enabled) return;
    if (span.first !== first || span.last !== last) setSpan({ first, last });
    if (!userActive && pendingOlder.current != null && messages[0]?.id !== pendingOlder.current) {
      pendingOlder.current = null;
    }
  }, [enabled, first, last, userActive, messages]);

  const latest = () => setSpan(bounds(messages, Math.max(0, messages.length - PAGE), messages.length));

  const expandOlder = (node, force = false) => {
    if (start <= 0) return false;
    const fits = force && node.scrollHeight === node.clientHeight;
    const currentVisible = fits ? null : visibleRange(node, messages, domIdOf, rowAttribute);
    if (!currentVisible && !force) return false;
    const threshold = force ? EDGE : Math.max(EDGE, node.clientHeight * PREFETCH_SCREENS);
    if (node.scrollTop >= threshold) return false;
    const nextStart = groupStart(messages, Math.max(0, start - PAGE));
    const nextEnd = Math.max(currentVisible ? currentVisible.last + 1 : start, Math.min(end, nextStart + READING_LIMIT));
    setSpan(bounds(messages, nextStart, nextEnd));
    return 'older';
  };

  const expandNewer = (node, force = false) => {
    if (end >= messages.length) return false;
    if (maxScrollTop(node) - node.scrollTop >= EDGE) return false;
    const fits = force && node.scrollHeight === node.clientHeight;
    const currentVisible = fits ? null : visibleRange(node, messages, domIdOf, rowAttribute);
    const nextEnd = Math.min(messages.length, end + PAGE);
    const nextStart = groupStart(messages, Math.min(currentVisible?.first ?? end, Math.max(start, nextEnd - READING_LIMIT)));
    setSpan(bounds(messages, nextStart, nextEnd));
    return 'newer';
  };

  const mountPendingOlder = () => {
    if (pendingOlder.current == null || messages[0]?.id === pendingOlder.current) return false;
    pendingOlder.current = null;
    if (start <= 0) return false;
    const nextStart = groupStart(messages, Math.max(0, start - PAGE));
    const nextEnd = Math.min(end, nextStart + READING_LIMIT);
    setSpan(bounds(messages, nextStart, nextEnd));
    return 'older';
  };

  const onScroll = (node, direction) => {
    if (direction !== 'newer') {
      const older = expandOlder(node, direction === 'older');
      if (older) return older;
    }
    if (direction !== 'older') {
      const newer = expandNewer(node, direction === 'newer');
      if (newer) return newer;
    }
    return false;
  };

  const isOlderPending = () => pendingOlder.current != null && pendingOlder.current === messages[0]?.id;

  return enabled ? {
    messages: selected,
    atLatest: end === messages.length,
    atOldest: start === 0,
    latest,
    onScroll,
    expandOlder,
    expandNewer,
    mountPendingOlder,
    isOlderPending,
    requestOlder: () => { pendingOlder.current = messages[0]?.id; },
  } : null;
}

function composeScrollHandlers(follow, edgeInput, onScroll) {
  return {
    onScroll,
    onWheel: event => { follow.onWheel?.(event); edgeInput.onWheel(event); },
    onTouchStart: event => { follow.onTouchStart?.(event); edgeInput.onTouchStart(event); },
    onTouchEnd: event => { follow.onTouchEnd?.(event); edgeInput.onTouchEnd(event); },
    onTouchCancel: event => { follow.onTouchCancel?.(event); edgeInput.onTouchCancel(event); },
    onPointerDown: event => { follow.onPointerDown?.(event); },
    onKeyDown: event => { follow.onKeyDown?.(event); edgeInput.onKeyDown(event); },
  };
}

export function useWindowEdgeInput(onDirection) {
  const touchStart = useRef(null);
  const onWheel = event => {
    if (!event.ctrlKey && !event.metaKey && !event.shiftKey && Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
      onDirection(event.deltaY < 0 ? 'older' : 'newer', 'wheel');
    }
  };
  const onTouchStart = event => {
    const node = event.currentTarget;
    touchStart.current = event.touches.length === 1
      ? { point: event.touches[0], atTop: node.scrollTop <= 0, atBottom: isAtBottom(node, 1) }
      : null;
  };
  const onTouchEnd = event => {
    const start = touchStart.current;
    touchStart.current = null;
    if (!start || event.touches.length) return;
    const touch = event.changedTouches[0];
    const dy = touch.clientY - start.point.clientY;
    if (Math.abs(dy) <= 12 || Math.abs(dy) <= Math.abs(touch.clientX - start.point.clientX)) return;
    if (dy > 0 && start.atTop) onDirection('older', 'touch');
    if (dy < 0 && start.atBottom) onDirection('newer', 'touch');
  };
  const onTouchCancel = () => { touchStart.current = null; };
  const onKeyDown = event => {
    if (event.target !== event.currentTarget || event.defaultPrevented || isComposing(event) || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const direction = ['PageUp', 'Home', 'ArrowUp'].includes(event.key) ? 'older'
      : ['PageDown', 'End', 'ArrowDown'].includes(event.key) ? 'newer' : null;
    if (direction && onDirection(direction, 'key')) event.preventDefault();
  };
  return { onWheel, onTouchStart, onTouchEnd, onTouchCancel, onKeyDown };
}

function canRequestOlder(follow, window, paging, node) {
  if (!node || follow.followRef.current || !paging || paging.older == null || paging.reading || paging.failed) return false;
  if (window?.isOlderPending?.()) return false;
  return window?.atOldest !== false && node.scrollTop < EDGE;
}

export function useReadingScrollHandlers({ follow, window, under, paging, readOlder, reportKeep, keepIds }) {
  const latest = useRef({ window, under, paging, readOlder, reportKeep, keepIds });
  latest.current = { window, under, paging, readOlder, reportKeep, keepIds };

  const settledPage = (node, direction) => {
    const cur = latest.current;
    if (cur.under || !node) return false;
    cur.reportKeep?.(follow.followRef.current ? [] : cur.keepIds());
    if (follow.followRef.current) return false;
    if (cur.window?.mountPendingOlder?.()) return true;
    if (direction !== 'newer') {
      if (cur.window?.expandOlder(node, false)) return true;
      if (canRequestOlder(follow, cur.window, cur.paging, node)) {
        cur.window?.requestOlder();
        cur.readOlder();
        return true;
      }
    }
    if (direction !== 'older' && cur.window?.expandNewer(node, false)) return true;
    return false;
  };

  follow.setSettledHandler?.(settledPage);

  const onScroll = event => {
    if (follow.onScroll(event) === false) return;
    const cur = latest.current;
    if (cur.under) return;
    const node = follow.scrollRef.current;
    cur.reportKeep?.(follow.followRef.current ? [] : cur.keepIds());
    if (canRequestOlder(follow, cur.window, cur.paging, node)) {
      cur.window?.requestOlder();
      cur.readOlder();
    }
  };

  const edgeInput = useWindowEdgeInput((direction, source) => {
    const cur = latest.current;
    if (cur.under || !cur.window) return false;
    const node = follow.scrollRef.current;
    if (!node) return false;
    const fitsViewport = maxScrollTop(node) <= 0;
    const canPageImmediately = fitsViewport || (source !== 'touch' && !follow.isUserActive?.());
    if (direction === 'older' && node.scrollTop <= 0 && (!cur.window.atOldest || (cur.paging?.older != null && !cur.paging.reading && !cur.paging.failed))) {
      if (!canPageImmediately) return false;
      follow.pause();
      follow.captureReadingAnchors?.();
      if (cur.window.expandOlder(node, true)) return true;
      if (canRequestOlder(follow, cur.window, cur.paging, node)) {
        cur.window.requestOlder();
        cur.readOlder();
        return true;
      }
    }
    if (direction === 'newer' && isAtBottom(node, 1) && !follow.followRef.current) {
      if (!canPageImmediately) return false;
      if (!cur.window.atLatest) return !!cur.window.expandNewer(node, true);
      follow.resumeIfLatest(true);
      return true;
    }
    return false;
  });

  const retryOlder = () => {
    if (!under && paging && !paging.reading && paging.older != null) {
      window?.requestOlder();
      readOlder();
    }
  };

  const handlers = composeScrollHandlers(follow, edgeInput, onScroll);
  return window ? { ...handlers, scrollHandlers: handlers, retryOlder } : { onScroll, scrollHandlers: { onScroll }, retryOlder };
}

function useOutputScrollHandlers(follow, window) {
  const reachedBottom = useRef(false);
  useLayoutEffect(() => {
    if (!reachedBottom.current) return;
    reachedBottom.current = false;
    const node = follow.scrollRef.current;
    if (node && window.atLatest && isAtBottom(node, 1)) follow.resumeIfLatest(true);
  });

  const windowLatest = useRef(window);
  windowLatest.current = window;

  const page = (node, direction, force = false) => {
    const win = windowLatest.current;
    const loaded = direction === 'older'
      ? win.expandOlder(node, force)
      : direction === 'newer'
        ? win.expandNewer(node, force)
        : win.onScroll(node);
    if (!loaded) return false;
    if (loaded === 'older') follow.preservePrepend();
    reachedBottom.current = loaded === 'newer' && isAtBottom(node, 1);
    return true;
  };

  follow.setSettledHandler?.((node, direction) => {
    if (follow.followRef.current) return false;
    return page(node, direction, false);
  });

  const onScroll = event => {
    follow.onScroll(event);
  };

  const edgeInput = useWindowEdgeInput((direction, source) => {
    const node = follow.scrollRef.current;
    const win = windowLatest.current;
    if (!node || !win) return false;
    const fitsViewport = maxScrollTop(node) <= 0;
    const canPageImmediately = fitsViewport || (source !== 'touch' && !follow.isUserActive?.()) || (source === 'touch' && !follow.hasScrolledDuringInput?.() && (follow.isReleaseSettling?.() || !follow.isUserActive?.()));
    if (direction === 'older' && node.scrollTop <= 0 && !win.atOldest) {
      if (!canPageImmediately) return false;
      follow.pause();
      follow.captureReadingAnchors?.();
      return page(node, 'older', true);
    }
    if (direction === 'newer' && isAtBottom(node, 1) && !follow.followRef.current) {
      if (!canPageImmediately) return false;
      if (!win.atLatest) return page(node, 'newer', true);
      follow.resumeIfLatest(true);
      return true;
    }
    return false;
  });

  return composeScrollHandlers(follow, edgeInput, onScroll);
}

const outputId = message => message.id;

export function useOutputMessageWindow(follow, position, messages) {
  const restored = useRef(false);
  const saved = !restored.current && position?.following === false
    ? position.rows.find(row => messages.some(message => outputId(message) === row.id))
    : null;
  useLayoutEffect(() => { if (messages.length) restored.current = true; }, [messages.length]);
  const window = useMessageWindow({ enabled: true, messages, follow, saved, rowIdOf: outputId, domIdOf: outputId, rowAttribute: 'data-message-id' });
  return { ...window, scrollHandlers: useOutputScrollHandlers(follow, window) };
}
