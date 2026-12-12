import { useEffect, useRef, useState } from 'react';
import { playTransition, transitionParams, canAnimate, slideIn, slideOutFrom, slideBackFrom } from './pageTransition.js';

// 手机页的转场状态机：进出转场、退层队列、文件页退场计时、边缘右滑的跟手/接棒/弹回都住这里，MobileApp 只接线。
// 「减少动态效果」一个口径守所有入口（canAnimate）：开着 ⇒ 不跟手、不弹回、进退一下换掉，手势功能保留。
// 退层排队（rev1 B1）：一切按最新层栈走（stackRef/applyBackRef 每渲染刷新），不用旧闭包；在路上的退层数
// 经 pendingRef 报给 mobileHistory——历史条目按「页面落完后的深度」对齐，连按返回不会被当成重新进入。
export default function useNavTransition({ shellRef, stack, baseKey, baseView, applyBack, hideFiles }) {
  const [transition, setTransition] = useState(null);   // {dir:'in',from} | {dir:'out',top,fromX}
  const [filesLeaving, setFilesLeaving] = useState(false);
  const [scrollTops] = useState(() => new Map());
  const transitionLock = useRef(false), skipEnter = useRef(false), outActive = useRef(false);
  const filesLeavingRef = useRef(false), filesLeaveTimer = useRef(0);
  useEffect(() => () => clearTimeout(filesLeaveTimer.current), []);   // 卸载时把退场那下短 timer 也清掉
  const queuedBack = useRef(0), swipeFromX = useRef(0);
  const pageEl = useRef(null);
  const stackRef = useRef(stack); stackRef.current = stack;
  const applyBackRef = useRef(applyBack); applyBackRef.current = applyBack;
  const hideFilesRef = useRef(hideFiles); hideFilesRef.current = hideFiles;

  // 在路上的退层数（退层转场 + 文件页退场 + 排队）：getter 对象，任何时候读 .current 都是现值
  const pendingBox = useRef(null);
  if (!pendingBox.current) pendingBox.current = { get current() { return queuedBack.current + (outActive.current ? 1 : 0) + (filesLeavingRef.current ? 1 : 0); } };
  const pendingRef = pendingBox.current;

  const backOne = () => {   // 返回一层只有这一份：屏幕返回钮、边缘右滑、手机「返回」共用
    const top = stackRef.current[stackRef.current.length - 1];
    if (!top || pendingRef.current >= stackRef.current.length) return;
    if (top === 'settings' || top === 'workspace-settings' || top === 'find') { applyBackRef.current(top); return; }   // 模态弹窗、对话里搜不进转场舞台，直接关
    if (top === 'files') { closeFiles(); return; }   // 文件页退场走自己的 CSS 动画
    if (transitionLock.current || filesLeavingRef.current) { queuedBack.current += 1; return; }   // 途中再退：排队，一次只退一层
    if (!canAnimate()) { applyBackRef.current(top); return; }
    transitionLock.current = true;
    outActive.current = true;
    const fromX = swipeFromX.current; swipeFromX.current = 0;
    setTransition({ dir: 'out', top, fromX });
  };

  // 退层落完（层栈变了）且排队还有 ⇒ 接着退下一层。在渲染后的 effect 里跑：stackRef 一定是新的，
  // 不会像 setTimeout 那样抢在 React 渲染前拿旧栈顶空退（rev1 B1 实锤的竞态）。
  useEffect(() => {
    if (queuedBack.current > 0 && !transitionLock.current && !filesLeavingRef.current) { queuedBack.current -= 1; backOne(); }
  });

  const closeFiles = () => {   // 文件页退场走自己的 CSS 动画（.files-leaving），不占转场舞台
    if (filesLeavingRef.current) { queuedBack.current += 1; return; }   // 退场途中的第二下返回：排队（rev1 B1）
    if (!canAnimate()) { hideFilesRef.current(); return; }
    filesLeavingRef.current = true;
    setFilesLeaving(true);
    filesLeaveTimer.current = setTimeout(() => {
      filesLeavingRef.current = false;
      setFilesLeaving(false);
      hideFilesRef.current();   // 层栈一变，上面那个 effect 接着消化排队的返回
    }, transitionParams(shellRef.current).ms + 20);
  };

  // 转场播放：完成（或兜底）才落状态/清场，⛔ 退到一半卡住；退层落状态后若还有排队，接着退下一层
  useEffect(() => {
    if (!transition) return;
    const el = pageEl.current;
    if (!el) { transitionLock.current = false; outActive.current = false; setTransition(null); return; }
    return playTransition(el, transition.dir === 'in' ? slideIn : slideOutFrom(transition.fromX || 0), () => {
      transitionLock.current = false;
      if (transition.dir === 'out') { outActive.current = false; skipEnter.current = true; applyBackRef.current(transition.top); }
      setTransition(null);   // 层栈随这次落状态变，排队由上面那个 effect 消化
    });
  }, [transition]);

  // 底页换 key（进层/外部导航）⇒ 播滑入；退层落状态那下不播（skipEnter）。转场途中被通知导航改了 ⇒ 那次退作废，按新状态播进
  const prevBase = useRef(null);
  useEffect(() => {
    const prev = prevBase.current;
    prevBase.current = { key: baseKey, view: baseView };
    if (!prev || prev.key === baseKey) return;
    if (skipEnter.current) { skipEnter.current = false; return; }   // 先认自己的退层落点：这次是退层落状态，不播进、更不许当外部打断清场（rev1 B1：先查锁把刚起的下一段退层误杀了）
    if (transitionLock.current) {   // 退层动画途中被不经过守卫的导航改了（通知点进来）：那次退作废，按新状态播进
      transitionLock.current = false;
      outActive.current = false;
      queuedBack.current = 0;
      setTransition(null);
    }
    if (!canAnimate()) return;
    transitionLock.current = true;
    setTransition({ dir: 'in', from: prev.view });
  }, [baseKey]);

  const guard = fn => (...args) => { if (!transitionLock.current && !filesLeavingRef.current) fn(...args); };   // 转场/退场途中不吃第二下（⛔连进两层）

  // —— 边缘右滑的视觉三件套（手势判定在 edgeSwipe.js）——
  const overlayTop = () => { const top = stackRef.current[stackRef.current.length - 1]; return top === 'files' || top === 'settings' || top === 'workspace-settings' || top === 'find'; };
  const followFinger = dx => {
    if (!canAnimate() || overlayTop()) return;   // 减少动态效果不跟手；盖层不跟手（文件页退场有自己的动画，设置是模态）
    const el = pageEl.current;
    if (el) el.style.transform = `translateX(${dx}px)`;
  };
  const swipeBaton = dx => {   // 过线松手：清掉跟手位移，记下接棒位置（退层动画从这里接着滑）
    const el = pageEl.current;
    const had = el && el.style.transform;
    if (el) el.style.transform = '';
    if (!canAnimate() || overlayTop() || !had) return;
    swipeFromX.current = dx;
  };
  const snapBack = dx => {   // 没过线/被撤销：弹回；减少动态效果 ⇒ 直接复位，没有中间帧
    const el = pageEl.current;
    if (!el || !el.style.transform) return;
    if (!canAnimate()) { el.style.transform = ''; return; }
    playTransition(el, slideBackFrom(dx), () => { el.style.transform = ''; });
  };

  const canBack = () => stackRef.current.length > 0 && !transitionLock.current && !filesLeavingRef.current;

  return { transition, filesLeaving, pageEl, scrollTops, backOne, closeFiles, guard, pendingRef, canBack, followFinger, swipeBaton, snapBack };
}
