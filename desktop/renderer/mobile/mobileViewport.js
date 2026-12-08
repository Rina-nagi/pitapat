const KEYBOARD_THRESHOLD = 80;
const KB_STORAGE_PREFIX = 'mousecrew.mobile.kbHeight.';
const DEFAULT_KB_HEIGHT = { portrait: 390, landscape: 220 };

const subscribers = new Set();
const motionHandlers = new Set();
const shellState = { height: null, top: null, keyboardOpen: false, caretHidden: false };
let stop;
let state = null;

function orientationKey(width, height) {
  return width > height ? 'landscape' : 'portrait';
}

function readStoredKbHeight(orientation) {
  try {
    const raw = window.localStorage?.getItem(`${KB_STORAGE_PREFIX}${orientation}`);
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 100 && parsed < 600) return Math.round(parsed);
  } catch {}
  return DEFAULT_KB_HEIGHT[orientation];
}

function writeStoredKbHeight(orientation, value) {
  try {
    window.localStorage?.setItem(`${KB_STORAGE_PREFIX}${orientation}`, String(value));
  } catch {}
}

function prefersReducedMotion() {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function editableFocused() {
  const active = document.activeElement;
  if (!active) return false;
  const tag = active.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || active.isContentEditable === true;
}

function sampleSafeBottom() {
  if (shellState.keyboardOpen || typeof getComputedStyle !== 'function') return state?.safeBottom ?? 0;
  const shell = document.querySelector?.('.mobile-shell');
  if (!shell) return state?.safeBottom ?? 0;
  const value = parseFloat(getComputedStyle(shell).paddingBottom);
  return Number.isFinite(value) && value >= 0 && value < 80 ? value : 0;
}

function readRawMetrics() {
  const viewport = window.visualViewport;
  const innerHeight = window.innerHeight || viewport?.height || 0;
  const viewportHeight = viewport?.height ?? innerHeight;
  const height = Math.min(innerHeight, viewportHeight);
  const top = viewport?.offsetTop || 0;
  const width = viewport?.width || window.innerWidth || 0;
  const scale = viewport?.scale ?? 1;
  const standalone = window.navigator?.standalone === true;
  return { innerHeight, viewportHeight, height, top, width, scale, standalone, hasViewport: !!viewport };
}

function computeFullHeight(metrics, previous) {
  if (!previous) return Math.max(metrics.innerHeight, metrics.viewportHeight);
  if (metrics.top !== 0 || Math.abs(metrics.innerHeight - metrics.viewportHeight) >= 4) return previous.fullHeight;
  const rotated = Math.abs(metrics.width - previous.width) > 4;
  if (rotated || metrics.innerHeight >= previous.fullHeight) return metrics.innerHeight;
  const drop = previous.fullHeight - metrics.innerHeight;
  if (drop <= KEYBOARD_THRESHOLD || !editableFocused()) return metrics.innerHeight;
  return previous.fullHeight;
}

function buildSnapshot(metrics, previous) {
  const fullHeight = computeFullHeight(metrics, previous);
  const keyboardOpen = fullHeight - metrics.height > KEYBOARD_THRESHOLD;
  const safeBottom = keyboardOpen ? (previous?.safeBottom ?? 0) : sampleSafeBottom();
  return {
    height: metrics.height,
    top: metrics.top,
    width: metrics.width,
    fullHeight,
    safeBottom,
    keyboardOpen,
    standalone: metrics.standalone,
    canAnimate: metrics.standalone && metrics.hasViewport && !prefersReducedMotion(),
  };
}

export function readCommittedMobileShell() {
  return { height: shellState.height, top: shellState.top, keyboardOpen: shellState.keyboardOpen };
}

export function readSavedKeyboardHeight() {
  const current = state ?? buildSnapshot(readRawMetrics(), null);
  return readStoredKbHeight(orientationKey(current.width, current.fullHeight));
}

export function rememberKeyboardHeight(measured) {
  const current = state ?? buildSnapshot(readRawMetrics(), null);
  const kb = Math.round(measured);
  if (kb <= 100 || kb >= current.fullHeight - KEYBOARD_THRESHOLD) return;
  writeStoredKbHeight(orientationKey(current.width, current.fullHeight), kb);
}

export function measureMobileSafeBottom() {
  const measured = sampleSafeBottom();
  if (state && !state.keyboardOpen) state = { ...state, safeBottom: measured };
  return measured;
}

export function readMobileViewport() {
  const metrics = readRawMetrics();
  if (Math.abs(metrics.scale - 1) > 0.01 && state) return state;
  state = buildSnapshot(metrics, state);
  return state;
}

export function commitMobileShell({ height, top = 0, keyboardOpen = false }) {
  const root = document.documentElement;
  if (height !== shellState.height) {
    root.style.setProperty('--mobile-height', `${height}px`);
    shellState.height = height;
  }
  if (top !== shellState.top) {
    root.style.setProperty('--mobile-top', `${top}px`);
    shellState.top = top;
  }
  if (keyboardOpen !== shellState.keyboardOpen) {
    if (root.dataset) {
      if (keyboardOpen) root.dataset.mobileKeyboard = 'open';
      else delete root.dataset.mobileKeyboard;
    }
    shellState.keyboardOpen = keyboardOpen;
  }
}

export function setMobileKeyboardCaretHidden(hidden) {
  const next = !!hidden;
  if (next === shellState.caretHidden) return;
  const root = document.documentElement;
  if (root.dataset) {
    if (next) root.dataset.mobileKbHideCaret = '1';
    else delete root.dataset.mobileKbHideCaret;
  }
  shellState.caretHidden = next;
}

export function registerMobileViewportMotionHandler(handler) {
  motionHandlers.add(handler);
  return () => {
    motionHandlers.delete(handler);
  };
}

function observeViewport() {
  const root = document.documentElement;
  const viewport = window.visualViewport;
  let previous = null;
  const update = (refresh = false) => {
    const metrics = readRawMetrics();
    if (Math.abs(metrics.scale - 1) > 0.01) return;
    const snapshot = buildSnapshot(metrics, state);
    state = snapshot;
    if (snapshot.keyboardOpen) rememberKeyboardHeight(snapshot.fullHeight - snapshot.height);
    let handled = false;
    for (const handler of motionHandlers) {
      if (handler(snapshot) === true) handled = true;
    }
    if (!handled) {
      commitMobileShell({ height: snapshot.height, top: snapshot.top, keyboardOpen: snapshot.keyboardOpen });
    }
    const changed = !previous
      || snapshot.height !== previous.height
      || snapshot.top !== previous.top
      || snapshot.width !== previous.width
      || snapshot.keyboardOpen !== previous.keyboardOpen;
    previous = snapshot;
    if (changed || refresh) {
      for (const { onLayout } of subscribers) onLayout?.(snapshot);
    }
  };
  const resize = () => update();
  const restore = () => update(true);
  const visible = () => { if (document.visibilityState === 'visible') restore(); };
  const events = [
    [window, 'resize', resize], [viewport, 'resize', resize], [viewport, 'scroll', resize],
    [window, 'pageshow', restore], [window, 'focus', restore], [document, 'visibilitychange', visible],
  ];
  for (const [target, name, callback] of events) target?.addEventListener(name, callback);
  update();
  return () => {
    for (const [target, name, callback] of events) target?.removeEventListener(name, callback);
    root.style.removeProperty('--mobile-height');
    root.style.removeProperty('--mobile-top');
    if (root.dataset) {
      delete root.dataset.mobileKeyboard;
      delete root.dataset.mobileKbHideCaret;
    }
    shellState.height = null;
    shellState.top = null;
    shellState.keyboardOpen = false;
    shellState.caretHidden = false;
    state = null;
  };
}

export function subscribeMobileViewport(onLayout) {
  const subscription = { onLayout };
  subscribers.add(subscription);
  stop ??= observeViewport();
  return () => {
    subscribers.delete(subscription);
    if (subscribers.size === 0) {
      stop();
      stop = undefined;
    }
  };
}
