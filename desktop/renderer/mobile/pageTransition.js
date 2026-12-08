// 进出转场只动 transform/opacity，用 WAAPI（element.animate）驱动：不换类名，旧页/当前页都保持挂载
// （滚动位置、⑧a 的计数都不丢），每次转场都是新动画对象，没有「类名没换导致动画不重跑」的死角。
// 时长/缓动的唯一来源是 page-transition.css 的 --mnav-ms / --mnav-ease；这里的 240 只是 CSS 不在时的兜底。
export function transitionParams(el) {
  const style = el && typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
  const ms = parseFloat(style?.getPropertyValue('--mnav-ms'));
  const easing = style?.getPropertyValue('--mnav-ease').trim();
  return { ms: Number.isFinite(ms) && ms > 0 ? ms : 240, easing: easing || 'ease-out' };
}

export const slideIn = [{ transform: 'translateX(100%)' }, { transform: 'translateX(0)' }];
export const slideOutFrom = x => [{ transform: `translateX(${x}px)` }, { transform: 'translateX(100%)' }];   // 不带透明度：半透明的页面临时拉低对比度，静态对比度检查会读到假值
export const slideBackFrom = x => [{ transform: `translateX(${x}px)` }, { transform: 'translateX(0)' }];
export const sheetOutFrom = y => [{ transform: `translateY(${y}px)` }, { transform: 'translateY(100%)' }];
export const sheetBackFrom = y => [{ transform: `translateY(${y}px)` }, { transform: 'translateY(0)' }];

// 「减少动态效果」的唯一口径：开着 ⇒ 所有入口一律不播（不跟手、不弹回、进退一下换掉）。CSS 的 animation:none 关不掉 Element.animate，所以由 JS 守。
export const canAnimate = () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;

// 播一段转场；完成（或兜底超时）时调 onDone。返回取消函数。
export function playTransition(el, keyframes, onDone) {
  if (!el || typeof el.animate !== 'function') { onDone(); return () => {}; }
  const { ms, easing } = transitionParams(el);
  const animation = el.animate(keyframes, { duration: ms, easing, fill: 'forwards' });
  let done = false;
  const finish = () => { if (done) return; done = true; clearTimeout(timer); try { animation.cancel(); } catch {} onDone(); };   // cancel 收掉 fill，out 完那刻这元素要画上一层的内容，不能停在 100%
  const timer = setTimeout(finish, ms + 160);
  animation.finished.then(finish, finish);
  return () => { done = true; clearTimeout(timer); animation.cancel(); };
}
