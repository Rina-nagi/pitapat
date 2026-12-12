import { useLayoutEffect, useRef, useState } from 'react';

export const TRIMMED = '…';

const lowSurrogate = code => code >= 0xdc00 && code <= 0xdfff;

// 只留最新那截：CSS 的行数截断留的是开头几行，所以对着一份隐形的同宽副本二分找出能放下的最早起点。
export default function useTailFit({ text, prefix, lines, layout }) {
  const measure = useRef(null);
  const [start, setStart] = useState(0);
  useLayoutEffect(() => {
    const node = measure.current;
    if (!node) return;
    const room = parseFloat(getComputedStyle(node).lineHeight) * lines + 1;
    const fits = from => {
      node.textContent = `${prefix}${from > 0 ? TRIMMED : ''}${text.slice(from)}`;
      return node.scrollHeight <= room;
    };
    let low = 0, high = text.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (fits(middle)) high = middle;
      else low = middle + 1;
    }
    setStart(lowSurrogate(text.charCodeAt(low)) ? low + 1 : low);
  }, [text, prefix, lines, layout]);
  return { measure, start };
}
