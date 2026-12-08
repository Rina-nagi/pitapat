import { useEffect, useRef } from 'react';

// 手机历史记录：层深 ⇄ history 条目。
// 进一层 pushState({mnav: 深})；收到 popstate（安卓返回键、浏览器后退、浏览器左边缘手势）调一次 onBack（只退一层）。
// 「前进」本单不做：探到 mnav 变大就 back 回去取消它。不用地址里的 #（会和 #pair= / #window= 撞）。
//
// 对齐口径（rev1 B1 的重写）：历史条目对齐的是「页面落完后的深度」——pendingRef 里是在路上的退层
// （退层转场/文件页退场/排队的返回），历史走在页面之前，不等动画；这样连按返回不会被当成重新进入。
// 外部减层（窗口被收走、失效通知回列表）：往回【逐条】走（go(-1) 接力），落点 mnav ≤ 目标就停——
// 通知抹地址会在中间留下同 mnav 的克隆条目，按条数算差一次跳会落空、剩下的忽略计数还会吞掉她下一次真按。
// location.hash 赋值（通知/配对进来那下）也发 popstate（state=null、先于 hashchange）：hash 非空直接忽略，
// hashchange 照旧处理。它推的克隆条目（同 mnav）之后会把一次真返回吃掉：落在同层条目 ⇒ 照退一层并再跨一条。
export default function useMobileHistory({ depth, pendingRef, onBack }) {
  const histDepth = useRef(0);      // 当前所在条目的 mnav
  const ignorePops = useRef(0);     // 程序自己走产生的 popstate 个数（每次 back/go 恰好一个）
  const chaseTarget = useRef(null); // 程序回退的目标深度（逐条走，到位清空）
  const backRef = useRef(onBack); backRef.current = onBack;
  const stepChaseRef = useRef(() => {});

  useEffect(() => {
    if (typeof window === 'undefined' || !window.history) return;
    if (window.history.state?.mnav == null) window.history.replaceState({ mnav: 0 }, '', window.location.pathname + window.location.search + window.location.hash);
    histDepth.current = window.history.state?.mnav ?? 0;   // 刚打的标记同步可读；测试里 replaceState 是 stub 读不回来，按 0 起
    const stepChase = () => {
      if (chaseTarget.current == null) return;
      if (histDepth.current <= chaseTarget.current) { chaseTarget.current = null; return; }
      ignorePops.current += 1;
      window.history.go(-1);
    };
    stepChaseRef.current = stepChase;
    const onPop = event => {
      if (window.location.hash) return;   // location.hash 赋值推条目那下：不是返回，hashchange 会处理
      const popped = event.state?.mnav;
      if (ignorePops.current > 0) {
        ignorePops.current -= 1;
        if (popped == null) { chaseTarget.current = null; return; }   // 落到没标记的条目：停，再走就出去了
        histDepth.current = popped;
        stepChase();
        return;
      }
      if (popped == null) return;   // 不是我们记的条目（页面外的历史）：不拦
      if (popped < histDepth.current) { histDepth.current = popped; backRef.current(); }
      else if (popped === histDepth.current) {   // 同层克隆条目（hash 那下推的）：这一按被它吃掉，照退一层并再跨一条
        histDepth.current = Math.max(0, popped - 1);
        backRef.current();
        ignorePops.current += 1;
        window.history.back();
      } else {   // popped > histDepth：前进，拦回（随之的 popstate 走忽略分支，不会误退）
        ignorePops.current += 1;
        window.history.back();
      }
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.history?.pushState !== 'function') return;
    const target = depth - (pendingRef?.current || 0);   // 历史对齐落完后的深度，不把在路上的退层当成重新进入
    if (target > histDepth.current) {
      while (histDepth.current < target) window.history.pushState({ mnav: ++histDepth.current }, '');
    } else if (target < histDepth.current) {
      chaseTarget.current = target;
      stepChaseRef.current();
    }
  }, [depth]);

  // 返回一层：有条目就走 history（popstate 里统一退），没条目（冷启动直接进层之类）直接退
  const goBack = () => {
    if (typeof window !== 'undefined' && window.history && histDepth.current > 0) window.history.back();
    else backRef.current();
  };
  // 系统返回已经退掉一条、这一层却没关（弹了确认、正在保存）：补回一条，下一次返回仍只退这一层
  const keep = () => {
    if (typeof window === 'undefined' || typeof window.history?.pushState !== 'function') return;
    window.history.pushState({ mnav: ++histDepth.current }, '');
  };
  return { goBack, keep };
}
