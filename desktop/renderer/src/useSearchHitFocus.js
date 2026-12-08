import { useEffect, useLayoutEffect, useRef } from 'react';
import './search-highlight.css';

const HIGHLIGHT_MS = 4000;

export default function useSearchHitFocus(follow, messages, focus, onMissing) {
  const done = useRef(null), timer = useRef(null), lit = useRef(null), framed = useRef(null);
  const unframe = () => { framed.current?.removeAttribute('data-search-current'); framed.current = null; };
  useEffect(() => () => { clearTimeout(timer.current); unframe(); }, []);
  useLayoutEffect(() => {
    if (!focus?.current) unframe();
    if (!focus || done.current === focus.key) return;
    const message = messages.find(item => item.rowId === focus.rowId);
    const box = follow.scrollRef.current;
    const row = message && box?.querySelector(`[data-chat-message-id="${CSS.escape(String(message.id))}"]`);
    if (!row) { if (focus.ready !== false) { done.current = focus.key; onMissing?.(); } return; }
    done.current = focus.key;
    follow.pause();
    follow.runProgramScroll(node => { node.scrollTop += row.getBoundingClientRect().top - node.getBoundingClientRect().top - (node.clientHeight - row.offsetHeight) / 2; });
    clearTimeout(timer.current);
    lit.current?.removeAttribute('data-search-hit');
    void row.offsetWidth;
    row.setAttribute('data-search-hit', '');
    lit.current = row;
    unframe();
    if (focus.current) { row.setAttribute('data-search-current', ''); framed.current = row; }
    timer.current = setTimeout(() => row.removeAttribute('data-search-hit'), HIGHLIGHT_MS);
  });
}
