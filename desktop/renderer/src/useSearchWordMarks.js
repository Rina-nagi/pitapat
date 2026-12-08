import { useEffect } from 'react';
import './search-highlight.css';

const MARK = 'search-words';

function rangesIn(row, needle) {
  const ranges = [], walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.data.toLowerCase();
    for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) {
      const range = new Range();
      range.setStart(node, at);
      range.setEnd(node, at + needle.length);
      ranges.push(range);
    }
  }
  return ranges;
}

export default function useSearchWordMarks(beside, query) {
  useEffect(() => {
    const surface = beside.current?.parentElement, needle = query.trim().toLowerCase();
    if (!surface || !needle) return;
    let frame = 0;
    const paint = () => {
      frame = 0;
      const rows = surface.querySelectorAll('[role="log"] [data-chat-message-id]');
      CSS.highlights.set(MARK, new Highlight(...[...rows].flatMap(row => rangesIn(row, needle))));
    };
    paint();
    const watch = new MutationObserver(() => { frame ||= requestAnimationFrame(paint); });
    watch.observe(surface, { childList: true, subtree: true, characterData: true });
    return () => { watch.disconnect(); cancelAnimationFrame(frame); CSS.highlights.delete(MARK); };
  }, [beside, query]);
}
