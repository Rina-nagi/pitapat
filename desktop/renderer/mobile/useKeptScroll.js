import { useLayoutEffect, useRef } from 'react';

const takeover = ['pointerdown', 'touchstart', 'wheel'];

// 重挂时内容可能还没读全，后读回来的层插在上面还会被浏览器的滚动锚定往下推：她动手之前一直按记下的位置放，她先动了手就不再管。
export default function useKeptScroll(tops, key, under) {
  const scroller = useRef(null), stopHolding = useRef(null);
  useLayoutEffect(() => () => stopHolding.current?.(), [key]);
  useLayoutEffect(() => {
    const node = scroller.current;
    if (!node || !tops.has(key)) return;
    const wanted = tops.get(key), doc = node.ownerDocument;
    const place = () => { node.scrollTop = wanted; };
    const grown = new doc.defaultView.MutationObserver(place);
    const stop = () => {
      stopHolding.current = null;
      grown.disconnect();
      for (const type of takeover) node.removeEventListener(type, stop);
      doc.removeEventListener('keydown', stop, true);
    };
    place();
    grown.observe(node, { childList: true, subtree: true, characterData: true });
    for (const type of takeover) node.addEventListener(type, stop, { passive: true });
    doc.addEventListener('keydown', stop, true);
    stopHolding.current = stop;
  }, []);
  const onScroll = event => { if (!under && !stopHolding.current) tops.set(key, event.currentTarget.scrollTop); };
  return { scroller, onScroll };
}
