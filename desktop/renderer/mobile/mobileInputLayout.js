import { useEffect, useLayoutEffect, useRef } from 'react';
import {
  readCommittedMobileShell,
  readMobileViewport,
  registerMobileViewportMotionHandler,
  subscribeMobileViewport,
} from './mobileViewport.js';
import {
  createMobileKeyboardMotion,
  findMobileAttachmentArea,
  planMobileKeyboardBudget,
} from './mobileKeyboardMotion.js';

const TAP_MOVE_LIMIT = 8;
const TAP_PRESS_LIMIT = 400;

function caretTop(input) {
  const style = getComputedStyle(input), mirror = document.createElement('div'), marker = document.createElement('span');
  mirror.setAttribute('aria-hidden', 'true');
  mirror.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;top:0;left:-10000px;box-sizing:border-box;';
  for (const name of ['fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'lineHeight', 'letterSpacing', 'wordSpacing', 'textIndent', 'padding', 'whiteSpace', 'overflowWrap', 'wordBreak', 'tabSize', 'direction', 'textAlign']) mirror.style[name] = style[name];
  mirror.style.width = `${input.clientWidth}px`;
  const end = input.selectionDirection === 'backward' ? input.selectionStart : input.selectionEnd;
  mirror.textContent = input.value.slice(0, end);
  marker.textContent = input.value.slice(end) || '.';
  mirror.appendChild(marker); document.body.appendChild(mirror);
  const top = marker.offsetTop;
  mirror.remove();
  return top;
}

function applyKeyboardHeightBudget(input, composer, messages, openHeightOverride) {
  const shell = readCommittedMobileShell();
  const openHeight = openHeightOverride === undefined ? (shell.keyboardOpen ? shell.height : null) : openHeightOverride;
  if (!openHeight || !composer) {
    input.style.maxHeight = '';
    findMobileAttachmentArea(composer, messages).list?.style.removeProperty('--mobile-kb-att-height');
    return;
  }
  const budget = planMobileKeyboardBudget(openHeight, { composer, messages, input });
  input.style.maxHeight = budget.maxTextareaHeight < budget.taMax ? `${budget.maxTextareaHeight}px` : '';
  if (budget.attList) {
    if (budget.maxAttHeight < budget.attCap) budget.attList.style.setProperty('--mobile-kb-att-height', `${budget.maxAttHeight}px`);
    else budget.attList.style.removeProperty('--mobile-kb-att-height');
  }
}

export default function useMobileInputLayout(field, value, attachmentCount, { root, frame, follow } = {}) {
  const frameId = useRef(null), prepared = useRef(null), returning = useRef(null), opening = useRef(null), measuredWidth = useRef(null);
  const followRef = useRef(follow);
  followRef.current = follow;
  const motionRef = useRef(null);

  const revealCaret = () => {
    const input = field.current;
    if (!input || document.activeElement !== input) return;
    const style = getComputedStyle(input), top = caretTop(input), bottom = top + parseFloat(style.lineHeight);
    const paddingTop = parseFloat(style.paddingTop), paddingBottom = parseFloat(style.paddingBottom);
    if (top < input.scrollTop + paddingTop) input.scrollTop = Math.max(0, top - paddingTop);
    else if (bottom > input.scrollTop + input.clientHeight - paddingBottom) input.scrollTop = bottom - input.clientHeight + paddingBottom;
  };

  const measure = openHeightOverride => {
    const input = field.current;
    if (!input) return;
    applyKeyboardHeightBudget(input, root?.current, followRef.current?.scrollRef?.current, openHeightOverride);
    const restoring = measuredWidth.current === null;
    const atEnd = input.scrollHeight - input.clientHeight - input.scrollTop <= 1;
    const scroll = input.scrollTop;
    input.style.height = 'auto';
    input.style.height = `${input.scrollHeight}px`;
    input.scrollTop = document.activeElement !== input && (restoring || atEnd) ? input.scrollHeight : scroll;
    measuredWidth.current = input.clientWidth;
    revealCaret();
  };

  const schedule = () => { cancelAnimationFrame(frameId.current); frameId.current = requestAnimationFrame(revealCaret); };

  useLayoutEffect(() => { measure(); }, [value, attachmentCount]);

  useEffect(() => {
    const motion = createMobileKeyboardMotion({
      getElements: () => ({ composer: root?.current || null, messages: followRef.current?.scrollRef?.current || null, input: field.current || null }),
      isFollowing: () => followRef.current?.followRef?.current ?? (followRef.current?.mode === 'follow'),
      stickIfFollowing: () => followRef.current?.stickIfFollowing?.(),
      onCommitResize: height => measure(height),
    });
    motionRef.current = motion;
    const unregisterMotion = registerMobileViewportMotionHandler(motion.handleViewport);
    const unsubscribe = subscribeMobileViewport(() => {
      const input = field.current;
      if (!input || motion.isActive()) return;
      const shell = readCommittedMobileShell();
      if (input.clientWidth !== measuredWidth.current || shell.keyboardOpen || input.style.maxHeight) measure();
      else revealCaret();
    });
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') motion.handleHidden();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelAnimationFrame(frameId.current);
      opening.current?.();
      document.removeEventListener('visibilitychange', onVisibility);
      unregisterMotion();
      motion.dispose();
      motionRef.current = null;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    const target = frame?.current;
    if (!target) return undefined;
    const touch = { active: false, x: 0, y: 0, t: 0, moved: false };
    const onTouchStart = event => {
      if (event.touches.length !== 1) { touch.active = false; return; }
      touch.active = true;
      touch.x = event.touches[0].clientX;
      touch.y = event.touches[0].clientY;
      touch.t = performance.now();
      touch.moved = false;
    };
    const onTouchMove = event => {
      if (!touch.active || event.touches.length !== 1) return;
      if (Math.abs(event.touches[0].clientX - touch.x) > TAP_MOVE_LIMIT || Math.abs(event.touches[0].clientY - touch.y) > TAP_MOVE_LIMIT) {
        touch.moved = true;
      }
    };
    const onTouchCancel = () => { touch.active = false; };
    const onTouchEnd = event => {
      const active = touch.active;
      const moved = touch.moved;
      const pressMs = performance.now() - touch.t;
      touch.active = false;
      const input = field.current;
      if (!active || moved || pressMs > TAP_PRESS_LIMIT || !input || input.disabled || document.activeElement === input) return;
      if (event.target?.closest?.('button, a, input, select, [role="button"]')) return;
      if (!readMobileViewport().canAnimate) return;
      event.preventDefault();
      const end = input.value.length;
      input.focus({ preventScroll: true });
      input.setSelectionRange(end, end);
      motionRef.current?.startOpen();
      schedule();
    };
    target.addEventListener('touchstart', onTouchStart, { passive: true });
    target.addEventListener('touchmove', onTouchMove, { passive: true });
    target.addEventListener('touchcancel', onTouchCancel, { passive: true });
    target.addEventListener('touchend', onTouchEnd, { passive: false });
    return () => {
      target.removeEventListener('touchstart', onTouchStart);
      target.removeEventListener('touchmove', onTouchMove);
      target.removeEventListener('touchcancel', onTouchCancel);
      target.removeEventListener('touchend', onTouchEnd);
    };
  }, []);

  const onBlur = () => { motionRef.current?.handleBlur(); };

  const snapshot = () => {
    const input = field.current;
    return { editing: document.activeElement === input, start: input.selectionStart, end: input.selectionEnd, direction: input.selectionDirection };
  };
  const preparePicker = () => { prepared.current = snapshot(); };
  const openPicker = (input, onError) => {
    if (opening.current) return;
    returning.current = prepared.current || snapshot(); prepared.current = null;
    const keyboardVisible = () => readMobileViewport().keyboardOpen;
    const show = () => {
      opening.current?.(); opening.current = null;
      if (input.disabled) return;
      try { input.showPicker(); }
      catch (error) { console.warn('打开附件选择器失败', error); restorePicker(); onError(); }
    };
    if (!keyboardVisible()) { show(); return; }
    opening.current = subscribeMobileViewport(() => { if (!keyboardVisible()) show(); });
    field.current.blur();
    motionRef.current?.handleBlur();
  };
  const restorePicker = () => {
    const saved = returning.current; returning.current = null;
    if (saved?.editing) {
      field.current.focus();
      field.current.setSelectionRange(saved.start, saved.end, saved.direction);
    }
    schedule();
  };
  return { schedule, onBlur, preparePicker, openPicker, restorePicker };
}
