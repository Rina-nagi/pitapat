import {
  commitMobileShell,
  measureMobileSafeBottom,
  readMobileViewport,
  readSavedKeyboardHeight,
  setMobileKeyboardCaretHidden,
} from './mobileViewport.js';

const MIN_MESSAGE_HEIGHT = 44;
const STAGE_SELECTOR = '.mobile-conversation, .home-group, .meeting-room';
const MOTION = {
  delay: 85, open: 265, close: 280, adjust: 160, omega: 7.5, steps: 24,
  openTimeout: 650, closeTimeout: 360, matchTolerance: 4,
  easeOpen: 'cubic-bezier(0.22, 1, 0.36, 1)',
  easeClose: 'cubic-bezier(0.32, 0.72, 0, 1)',
};

function springProgress(u) {
  if (u <= 0) return 0;
  if (u >= 1) return 1;
  return (1 - (1 + MOTION.omega * u) * Math.exp(-MOTION.omega * u)) / (1 - (1 + MOTION.omega) * Math.exp(-MOTION.omega));
}

function buildSpringFactors(kbHeight, safeGap) {
  const denom = Math.max(1, kbHeight - safeGap);
  return Array.from({ length: MOTION.steps + 1 }, (_, i) => {
    const u = i / MOTION.steps;
    return { u, s: i === MOTION.steps ? 1 : Math.max(0, kbHeight * springProgress(u) - safeGap) / denom };
  });
}

function buildTrackFrames(factors, makeFrame) {
  return factors ? factors.map(({ u, s }) => ({ ...makeFrame(s), offset: u })) : [makeFrame(0), makeFrame(1)];
}

function lerp(from, to, s) {
  return from + (to - from) * s;
}

function rectHeight(el) {
  return el ? Math.round(el.getBoundingClientRect().height) : 0;
}

function readCssPx(style, prop, fallback) {
  const value = parseFloat(style?.getPropertyValue?.(prop));
  return Number.isFinite(value) ? value : fallback;
}

function readImgHeights(attList) {
  return new Map(Array.from(attList?.querySelectorAll?.('.attachment-image img') || [], img => [img, rectHeight(img)]));
}

function readTranslateY(element) {
  const tr = element && typeof getComputedStyle === 'function' ? getComputedStyle(element).transform : 'none';
  if (!tr || tr === 'none') return 0;
  const value = typeof window.DOMMatrixReadOnly === 'function'
    ? new window.DOMMatrixReadOnly(tr).m42
    : Number((tr.match(/matrix\(([^)]+)\)/)?.[1].split(',')[5]));
  return Number.isFinite(value) ? value : 0;
}

function computeMessageShift(messages, delta, following) {
  if (!following || !messages || delta <= 0) return 0;
  if (messages.scrollHeight >= messages.clientHeight - 2) return delta;
  const futureMax = Math.max(0, messages.scrollHeight - Math.max(0, messages.clientHeight - delta));
  return Math.max(0, Math.min(delta, futureMax - messages.scrollTop));
}

export function findMobileChatStage(composer) {
  return composer?.closest?.(STAGE_SELECTOR) || null;
}

export function findMobileAttachmentArea(composer, messages) {
  const inComposer = composer?.querySelector?.(':scope > .attachment-list') || null;
  if (inComposer) return { list: inComposer, shelf: null, inComposer: true };
  const shelf = messages?.querySelector?.('.mobile-private-shelf') || null;
  return { list: shelf?.querySelector?.('.mobile-private-attachments > .attachment-list') || null, shelf, inComposer: false };
}

function captureMetrics(composer, messages, input) {
  const area = findMobileAttachmentArea(composer, messages);
  return {
    ...area, bot: composer.getBoundingClientRect().bottom, compH: rectHeight(composer), taH: rectHeight(input),
    attH: rectHeight(area.list), imgHeights: readImgHeights(area.list),
    msgDy: readTranslateY(messages), shelfDy: readTranslateY(area.shelf), scrollTop: messages ? messages.scrollTop : 0,
  };
}

export function planMobileKeyboardBudget(openHeight, { composer, messages, input }) {
  const stageTop = findMobileChatStage(composer)?.getBoundingClientRect().top || 0;
  const topEdge = Math.round(Math.max(stageTop, messages ? messages.getBoundingClientRect().top : stageTop));
  const inStyle = input ? getComputedStyle(input) : null;
  const taMax = readCssPx(inStyle, '--mobile-ta-max', 154), minTa = readCssPx(inStyle, 'min-height', 44);
  const fieldHeight = input ? (rectHeight(input) || minTa) : 0, composerHeight = rectHeight(composer);
  const { list: attList, shelf, inComposer } = findMobileAttachmentArea(composer, messages);
  const attHeight = rectHeight(attList), attStyle = attList ? getComputedStyle(attList) : null;
  const attCap = attList ? readCssPx(attStyle, '--mobile-kb-att-cap', attHeight) : 0;
  const attPadY = attList ? readCssPx(attStyle, 'padding-top', 0) + readCssPx(attStyle, 'padding-bottom', 0) : 0;
  const composerChrome = Math.max(16, composerHeight - fieldHeight - (inComposer ? attHeight : 0));
  const contentBudget = Math.floor(openHeight - topEdge - composerChrome - MIN_MESSAGE_HEIGHT);
  const maxAttHeight = attList ? Math.max(0, Math.min(attCap, contentBudget - minTa)) : 0;
  const targetAttHeight = attList ? Math.min(Math.max(attHeight, attList.scrollHeight || 0), maxAttHeight) : 0;
  const targetImgHeight = attList ? Math.max(readCssPx(attStyle, '--mobile-kb-att-img-min', 0), maxAttHeight - attPadY) : 0;
  const maxTextareaHeight = contentBudget - targetAttHeight < taMax ? Math.max(minTa, contentBudget - targetAttHeight) : taMax;
  const targetTaHeight = input ? Math.min(fieldHeight, maxTextareaHeight) : 0;
  const targetCompHeight = composerHeight + (targetTaHeight - fieldHeight) + (inComposer ? targetAttHeight - attHeight : 0);
  return {
    composerHeight, fieldHeight, taMax, attList, shelf, inComposer, attHeight, attCap, maxAttHeight,
    targetAttHeight, targetImgHeight, maxTextareaHeight, targetTaHeight, targetCompHeight,
    compShrink: composerHeight - targetCompHeight, attShrink: attHeight - targetAttHeight,
  };
}

function needsTopClip(messages, composer) {
  const stage = findMobileChatStage(composer);
  return !!(messages && stage && messages.getBoundingClientRect().top - stage.getBoundingClientRect().top > 1);
}

function makeMoveFrame(dy, clipTop) {
  return clipTop
    ? { transform: `translate3d(0, ${dy.toFixed(2)}px, 0)`, clipPath: `inset(${Math.max(0, -dy).toFixed(2)}px 0px 0px 0px)` }
    : { transform: `translate3d(0, ${dy.toFixed(2)}px, 0)` };
}

function buildComposerFrames(factors, fromY, toY, fromH, toH, fixedH) {
  const resize = Math.abs(toH - fromH) > 1;
  return buildTrackFrames(factors, s => {
    const transform = `translate3d(0, ${lerp(fromY, toY, s).toFixed(2)}px, 0)`;
    if (!resize) return { transform };
    const h = lerp(fromH, toH, s);
    return { transform, height: `${h.toFixed(2)}px`, marginTop: `${(fixedH - h).toFixed(2)}px`, boxSizing: 'border-box', overflow: 'hidden' };
  });
}

function pushTrack(extras, el, active, factors, makeFrame) {
  if (el?.animate && active) extras.push({ el, frames: buildTrackFrames(factors, makeFrame) });
}

function buildExtraTracks({ factors, input, attList, shelf, inComposer, fromTaH, toTaH, fromAttH, toAttH, fixedAttH, imgTracks, fromShelfY, toShelfY }) {
  const extras = [];
  pushTrack(extras, input, Math.abs(toTaH - fromTaH) > 1, factors, s => ({ height: `${lerp(fromTaH, toTaH, s).toFixed(2)}px` }));
  pushTrack(extras, attList, Math.abs(toAttH - fromAttH) > 1, factors, s => {
    const h = lerp(fromAttH, toAttH, s);
    return inComposer ? { height: `${h.toFixed(2)}px`, overflow: 'hidden' } : { height: `${h.toFixed(2)}px`, marginTop: `${(fixedAttH - h).toFixed(2)}px`, overflow: 'hidden' };
  });
  for (const [img, fromImg, toImg] of imgTracks || []) {
    pushTrack(extras, img, Math.abs(toImg - fromImg) > 1, factors, s => ({ maxHeight: `${lerp(fromImg, toImg, s).toFixed(2)}px` }));
  }
  pushTrack(extras, shelf, Math.abs(toShelfY - fromShelfY) > 1, factors, s => makeMoveFrame(lerp(fromShelfY, toShelfY, s), false));
  return extras;
}

function buildOpenTracks({ factors, messages, input, st, delta, fromY, fromCompH, fromTaH, fromAttH, fromImgs, fromMsgY, fromShelfY }) {
  const compTopDelta = Math.max(0, delta - st.compShrink);
  const msgShift = st.followAtStart ? computeMessageShift(messages, Math.max(0, compTopDelta - (st.inComposer ? 0 : st.attShrink)), true) : 0;
  const imgTracks = Array.from(fromImgs, ([img, fromH]) => [img, fromH, Math.min(st.closedImgs.get(img) ?? fromH, st.targetImgH)]);
  return {
    msgShift,
    compFrames: buildComposerFrames(factors, fromY, -delta, fromCompH, st.targetCompH, st.closedCompH),
    msgFrames: Math.abs(msgShift + fromMsgY) > 1 || msgShift > 1 ? buildTrackFrames(factors, s => makeMoveFrame(lerp(fromMsgY, -msgShift, s), st.clipTop)) : null,
    extras: buildExtraTracks({
      factors, input, attList: st.attList, shelf: st.shelf, inComposer: st.inComposer,
      fromTaH, toTaH: st.targetTaH, fromAttH, toAttH: st.targetAttH, fixedAttH: st.closedAttH,
      imgTracks, fromShelfY, toShelfY: -(st.shelf ? Math.max(0, compTopDelta - msgShift) : 0),
    }),
  };
}

export function createMobileKeyboardMotion({ getElements, isFollowing, stickIfFollowing, onCommitResize }) {
  const state = {
    whole: null, compAnim: null, msgAnim: null, extraAnims: [],
    awaitingOpen: false, awaitingClose: false, openedByTap: false,
    fallbackTimer: null, lastVisibleH: readMobileViewport().fullHeight,
  };

  const cancelAnims = () => {
    for (const anim of [state.compAnim, state.msgAnim, ...state.extraAnims]) anim?.cancel();
    Object.assign(state, { compAnim: null, msgAnim: null, extraAnims: [] });
  };

  const stopAnim = () => {
    cancelAnims();
    state.whole = null;
    const { composer, messages } = getElements();
    if (composer) composer.style.transform = '';
    if (messages) Object.assign(messages.style, { transform: '', clipPath: '' });
    setMobileKeyboardCaretHidden(false);
  };

  const clearTimer = () => {
    if (state.fallbackTimer !== null) { clearTimeout(state.fallbackTimer); state.fallbackTimer = null; }
  };

  const resetFlags = () => { clearTimer(); Object.assign(state, { awaitingOpen: false, awaitingClose: false, openedByTap: false }); };

  const playBundle = (composer, messages, { compFrames, msgFrames, extras }, opts, st, onFinish) => {
    state.whole = st;
    state.compAnim = composer.animate(compFrames, opts);
    state.msgAnim = messages && msgFrames ? messages.animate(msgFrames, opts) : null;
    state.extraAnims = extras.map(({ el, frames }) => el.animate(frames, opts));
    const ref = state.compAnim;
    ref.onfinish = () => { if (state.compAnim === ref && state.whole === st) onFinish(st); };
  };

  const applyShell = (height, top, keyboardOpen) => {
    commitMobileShell({ height, top, keyboardOpen });
    state.lastVisibleH = height;
    onCommitResize?.(keyboardOpen ? height : null);
  };

  const atomicReset = vp => { resetFlags(); stopAnim(); applyShell(vp.fullHeight, 0, false); };

  const commitOpen = targetH => {
    const st = state.whole;
    if (!st || st.phase !== 'open') return;
    stopAnim();
    applyShell(Math.round(targetH), 0, true);
    if (st.followAtStart && isFollowing()) stickIfFollowing?.();
  };

  const retargetOpen = visibleH => {
    const st = state.whole, { composer, messages, input } = getElements();
    if (!st || st.phase !== 'open' || !composer) return;
    const cur = captureMetrics(composer, messages, input), delta = Math.max(0, st.closedBot - visibleH);
    cancelAnims();
    const b = planMobileKeyboardBudget(visibleH, { composer, messages, input });
    Object.assign(st, { compShrink: b.compShrink, attShrink: b.attShrink, targetCompH: b.targetCompHeight, targetTaH: b.targetTaHeight, targetAttH: b.targetAttHeight, targetImgH: b.targetImgHeight });
    const built = buildOpenTracks({
      factors: null, messages, input, st, delta, fromY: cur.bot - st.closedBot, fromCompH: cur.compH,
      fromTaH: cur.taH, fromAttH: cur.attH, fromImgs: cur.imgHeights, fromMsgY: cur.msgDy, fromShelfY: cur.shelfDy,
    });
    Object.assign(st, { targetH: visibleH, delta, msgShift: built.msgShift, vvConfirmed: true, animDone: false });
    playBundle(composer, messages, built, { duration: Math.max(120, Math.round(st.endTargetTime - performance.now())), easing: MOTION.easeOpen, fill: 'forwards' }, st, () => commitOpen(st.targetH));
  };

  const runFlip = ({ height, keyboardOpen, phase, duration, easing, hideCaret }) => {
    const { composer, messages, input } = getElements();
    if (!composer?.animate || !readMobileViewport().canAnimate) { applyShell(height, 0, keyboardOpen); return; }
    const before = captureMetrics(composer, messages, input), wasFollowing = isFollowing(), clipTop = needsTopClip(messages, composer);
    stopAnim();
    if (!keyboardOpen) state.openedByTap = false;
    applyShell(height, 0, keyboardOpen);
    if (wasFollowing) stickIfFollowing?.();
    const after = captureMetrics(composer, messages, input), compFromY = before.bot - after.bot;
    if (Math.abs(compFromY) < 2 && Math.abs(after.compH - before.compH) < 2) return;
    if (hideCaret) setMobileKeyboardCaretHidden(true);
    const msgFromY = before.msgDy - (messages ? before.scrollTop - messages.scrollTop : 0);
    const tracks = {
      compFrames: buildComposerFrames(null, compFromY, 0, before.compH, after.compH, after.compH),
      msgFrames: Math.abs(msgFromY) > 1 ? buildTrackFrames(null, s => makeMoveFrame(lerp(msgFromY, 0, s), clipTop)) : null,
      extras: buildExtraTracks({
        factors: null, input, attList: after.list, shelf: after.shelf, inComposer: after.inComposer,
        fromTaH: before.taH, toTaH: after.taH, fromAttH: before.attH, toAttH: after.attH, fixedAttH: after.attH,
        imgTracks: Array.from(after.imgHeights, ([img, toH]) => [img, before.imgHeights.get(img) ?? toH, toH]),
        fromShelfY: after.shelf ? ((before.bot - before.compH) - (after.bot - after.compH)) - msgFromY : 0, toShelfY: 0,
      }),
    };
    playBundle(composer, messages, tracks, { duration, easing, fill: 'backwards' }, { phase }, stopAnim);
  };

  const startClose = vp => {
    const wasOpen = state.lastVisibleH < vp.fullHeight - 80 || state.whole?.phase === 'open';
    if (!wasOpen || !state.openedByTap || vp.top > 0 || !vp.canAnimate) { atomicReset(vp); return; }
    runFlip({ height: vp.fullHeight, keyboardOpen: false, phase: 'close', duration: MOTION.close, easing: MOTION.easeClose, hideCaret: false });
  };

  const finishOpen = vp => {
    clearTimer();
    state.awaitingOpen = false;
    if (vp.top > 0) { stopAnim(); state.openedByTap = false; applyShell(vp.height, vp.top, true); return; }
    if (state.whole?.phase === 'open') {
      if (Math.abs(vp.height - state.whole.targetH) <= MOTION.matchTolerance) {
        Object.assign(state.whole, { targetH: vp.height, vvConfirmed: true });
        if (state.whole.animDone) commitOpen(vp.height);
      } else retargetOpen(vp.height);
      return;
    }
    applyShell(vp.height, 0, true);
    if (isFollowing()) stickIfFollowing?.();
  };

  const scheduleOpenTimeout = () => {
    clearTimer();
    state.fallbackTimer = setTimeout(() => {
      if (!state.awaitingOpen) return;
      state.awaitingOpen = false;
      const nowVp = readMobileViewport();
      if (nowVp.keyboardOpen) finishOpen(nowVp); else atomicReset(nowVp);
    }, MOTION.openTimeout);
  };

  const startOpen = () => {
    const vp = readMobileViewport(), { composer, messages, input } = getElements();
    if (!vp.canAnimate || !composer?.animate) return false;
    const prev = captureMetrics(composer, messages, input);
    clearTimer();
    stopAnim();
    Object.assign(state, { awaitingOpen: true, awaitingClose: false, openedByTap: true });
    const safeBottom = measureMobileSafeBottom(), predKb = readSavedKeyboardHeight();
    const predH = Math.max(200, vp.fullHeight - predKb), closedBot = Math.round(vp.fullHeight - safeBottom);
    const delta = Math.max(0, closedBot - predH), followAtStart = isFollowing();
    if (delta < 2) { applyShell(predH, 0, true); if (followAtStart) stickIfFollowing?.(); scheduleOpenTimeout(); return true; }
    const b = planMobileKeyboardBudget(predH, { composer, messages, input }), closedImgs = readImgHeights(b.attList);
    const startOffsetY = Math.min(0, prev.bot - closedBot), resuming = startOffsetY < -2;
    const st = {
      phase: 'open', targetH: predH, closedBot, closedCompH: b.composerHeight, closedAttH: b.attHeight, closedImgs,
      compShrink: b.compShrink, attShrink: b.attShrink, targetCompH: b.targetCompHeight, targetTaH: b.targetTaHeight,
      targetAttH: b.targetAttHeight, targetImgH: b.targetImgHeight, attList: b.attList, shelf: b.shelf, inComposer: b.inComposer,
      delta, msgShift: 0, followAtStart, clipTop: needsTopClip(messages, composer),
      endTargetTime: performance.now() + MOTION.delay + MOTION.open, vvConfirmed: false, animDone: false,
    };
    const built = buildOpenTracks({
      factors: resuming ? null : buildSpringFactors(predKb, safeBottom), messages, input, st, delta,
      fromY: resuming ? startOffsetY : 0, fromCompH: resuming ? prev.compH : b.composerHeight,
      fromTaH: resuming ? prev.taH : b.fieldHeight, fromAttH: resuming ? prev.attH : b.attHeight,
      fromImgs: resuming ? prev.imgHeights : closedImgs, fromMsgY: resuming ? prev.msgDy : 0, fromShelfY: resuming ? prev.shelfDy : 0,
    });
    st.msgShift = built.msgShift;
    setMobileKeyboardCaretHidden(true);
    playBundle(composer, messages, built, { duration: MOTION.open, delay: MOTION.delay, easing: resuming ? MOTION.easeOpen : 'linear', fill: 'forwards' }, st, () => {
      st.animDone = true;
      if (st.vvConfirmed) commitOpen(st.targetH);
    });
    scheduleOpenTimeout();
    return true;
  };

  const handleBlur = () => {
    const vp = readMobileViewport();
    if (!vp.canAnimate || state.awaitingClose) return;
    if (!state.openedByTap || vp.top > 0) {
      if (!state.whole && !state.awaitingOpen && !vp.keyboardOpen && vp.top === 0) return;
      clearTimer();
      state.awaitingOpen = false;
      // iOS 点按钮时先失焦、同一拍里再按当时的排版判这一下点到了谁：这一拍里排版不动，点击才落在手指下面那颗键上。
      state.fallbackTimer = setTimeout(() => { state.fallbackTimer = null; atomicReset(readMobileViewport()); }, 0);
      return;
    }
    Object.assign(state, { awaitingOpen: false, awaitingClose: true });
    clearTimer();
    startClose(vp);
    state.fallbackTimer = setTimeout(() => { state.awaitingClose = false; }, MOTION.closeTimeout);
  };

  const handleHidden = () => { resetFlags(); stopAnim(); };

  const handleViewport = vp => {
    if (!vp.canAnimate) return false;
    if (state.awaitingOpen) { if (vp.keyboardOpen) finishOpen(vp); return true; }
    if (state.awaitingClose) {
      if (!vp.keyboardOpen) { clearTimer(); state.awaitingClose = false; if (state.whole?.phase !== 'close') startClose(vp); }
      return true;
    }
    if (state.whole?.phase === 'close' && !vp.keyboardOpen) return true;
    if (vp.keyboardOpen && state.openedByTap && vp.top === 0) {
      if (state.whole?.phase === 'open') { if (Math.abs(vp.height - state.whole.targetH) > MOTION.matchTolerance) retargetOpen(vp.height); return true; }
      if (Math.abs(vp.height - state.lastVisibleH) > 6) {
        runFlip({ height: Math.round(vp.height), keyboardOpen: true, phase: 'adjust', duration: MOTION.adjust, easing: MOTION.easeOpen, hideCaret: true });
        return true;
      }
    }
    state.lastVisibleH = vp.keyboardOpen ? vp.height : vp.fullHeight;
    if (!vp.keyboardOpen) state.openedByTap = false;
    return false;
  };

  return { startOpen, handleBlur, handleHidden, handleViewport, isActive: () => !!(state.whole || state.awaitingOpen || state.awaitingClose), dispose: handleHidden };
}
