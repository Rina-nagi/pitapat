import { useLayoutEffect, useRef, useState } from 'react';
import useMessageWindow, { useReadingScrollHandlers } from './messageWindow.js';
import { findAnchor, segmentIndexOf, topVisibleMessage, visibleMessageIds } from './scrollFollowGeometry.js';

const memoryRemembered = new Map();

export const rememberKey = (deviceId, chatKey) => `mread:${deviceId}:${chatKey}`;

export function readRemembered(key) {
  let raw = memoryRemembered.get(key) ?? null;
  if (raw == null) {
    try { raw = globalThis.localStorage?.getItem(key) ?? null; } catch {}
  }
  if (raw == null) return null;
  try {
    const saved = JSON.parse(raw);
    return saved && saved.id != null && typeof saved.off === 'number' ? saved : null;
  } catch {
    return null;
  }
}

export function writeRemembered(key, value) {
  const text = JSON.stringify(value);
  memoryRemembered.set(key, text);
  try { globalThis.localStorage?.setItem(key, text); } catch {}
}

const quoteAttr = value => value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

export function restoreReadingPosition(follow, messages, rowIdOf, domIdOf, anchor, goal) {
  const node = follow.scrollRef.current;
  const el = node ? node.querySelector(`[data-chat-message-id="${quoteAttr(String(domIdOf(anchor)))}"]`) : null;
  const lastItem = goal.last != null ? messages.find(message => rowIdOf(message) === goal.last) ?? null : null;
  follow.restore(anchor, el, goal.off, lastItem);
  return node && el
    ? { id: goal.id, seg: goal.seg, off: goal.off, actualOffset: el.getBoundingClientRect().top - node.getBoundingClientRect().top }
    : null;
}

function lastRowWithId(node, messages, rowIdOf, domIdOf) {
  const els = node.querySelectorAll('[data-chat-message-id]');
  for (let i = els.length - 1; i >= 0; i--) {
    const domId = els[i].getAttribute('data-chat-message-id');
    const message = messages.find(item => String(domIdOf(item)) === domId);
    if (message && rowIdOf(message) != null) return { message, el: els[i] };
  }
  return null;
}

export function rememberReadingPosition(node, messages, rowIdOf, domIdOf, bottom, storageKey, restored) {
  let found = null;
  if (bottom) {
    found = lastRowWithId(node, messages, rowIdOf, domIdOf);
  } else {
    const top = topVisibleMessage(node, messages, domIdOf);
    if (top && rowIdOf(top.message) != null) found = top;
  }
  if (!found) return false;
  const tail = [...messages].reverse().find(item => rowIdOf(item) != null);
  const id = rowIdOf(found.message);
  const seg = segmentIndexOf(found.message);
  const actualOffset = found.el.getBoundingClientRect().top - node.getBoundingClientRect().top;
  const unchanged = restored && id === restored.id && seg === (restored.seg ?? 0) && actualOffset === restored.actualOffset;
  const off = unchanged ? restored.off : actualOffset;
  writeRemembered(storageKey, { id, off, bottom, last: tail ? rowIdOf(tail) : null, seg });
  return true;
}

export function useReadPosition({ follow, messages, rowIdOf = message => message.rowId, domIdOf = message => message.id, storageKey, under = false, paging, readOlder, reportKeep, missing = 'hunt', windowed = false }) {
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const restored = useRef(false), hunt = useRef(null);
  const [, setHuntTick] = useState(0);
  const saved = under ? null : hunt.current ?? (!restored.current && storageKey ? readRemembered(storageKey) : null);
  const window = useMessageWindow({ enabled: windowed, messages, follow, saved, rowIdOf, domIdOf, rowAttribute: 'data-chat-message-id' });
  follow.windowRef.current = window;

  const keepIds = () => {
    const keep = [];
    const currentSaved = storageKey ? readRemembered(storageKey) : null;
    if (currentSaved?.id != null) keep.push(currentSaved.id);
    const node = follow.scrollRef.current;
    if (node) keep.push(...visibleMessageIds(node, messagesRef.current, domIdOf, rowIdOf));
    return keep;
  };

  useLayoutEffect(() => {
    if (under || !storageKey) return undefined;
    const node = follow.scrollRef.current;
    if (!node) return undefined;
    const remember = () => {
      if (rememberReadingPosition(node, messagesRef.current, rowIdOf, domIdOf, follow.followRef.current, storageKey, restored.current)) {
        reportKeep?.(keepIds());
      }
    };
    const onHide = () => { if (document.visibilityState === 'hidden') remember(); };
    document.addEventListener('visibilitychange', onHide);
    return () => { document.removeEventListener('visibilitychange', onHide); remember(); };
  }, [under, storageKey]);

  useLayoutEffect(() => {
    if (under || !storageKey || restored.current || !messages.length) return;
    restored.current = true;
    const currentSaved = readRemembered(storageKey);
    if (!currentSaved) return;
    reportKeep?.(keepIds());
    const anchor = findAnchor(messages, rowIdOf, currentSaved.id, currentSaved.seg);
    if (!anchor) {
      if (missing === 'bottom') { follow.resetToBottom(); return; }
      hunt.current = { id: currentSaved.id, off: currentSaved.off, last: currentSaved.last ?? null, seg: currentSaved.seg ?? 0, pages: 0 };
      setHuntTick(tick => tick + 1);
      return;
    }
    if (currentSaved.bottom && messages.indexOf(anchor) === messages.length - 1) return;
    restored.current = restoreReadingPosition(follow, messages, rowIdOf, domIdOf, anchor, currentSaved) ?? restored.current;
  }, [messages]);

  useLayoutEffect(() => {
    const goal = hunt.current;
    if (!goal || under || !paging || paging.reading) return;
    const anchor = findAnchor(messages, rowIdOf, goal.id, goal.seg);
    if (anchor) {
      hunt.current = null;
      restored.current = restoreReadingPosition(follow, messages, rowIdOf, domIdOf, anchor, goal) ?? restored.current;
      return;
    }
    if (goal.pages >= 3 || paging.older == null) { hunt.current = null; follow.resetToBottom(); return; }
    goal.pages += 1;
    reportKeep?.(keepIds());
    readOlder();
  }, [messages, paging, under]);

  const handlers = useReadingScrollHandlers({ follow, window, under, paging, readOlder, reportKeep, keepIds });
  return { ...handlers, messages: window?.messages ?? messages, paging: window?.atOldest !== false ? paging : null };
}
