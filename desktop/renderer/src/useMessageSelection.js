import { useEffect, useRef } from 'react';

export default function useMessageSelection({ scrollRef, enabled, onProcessLayout }) {
  const layout = useRef(onProcessLayout);
  layout.current = onProcessLayout;
  useEffect(() => {
    if (!enabled) return;
    const node = scrollRef.current;
    const processLayout = () => layout.current();
    const click = event => {
      const selection = window.getSelection();
      if (event.detail > 0 && event.target.closest('[data-copy-body]') && selection && !selection.isCollapsed && String(selection).length > 0) {
        event.preventDefault(); event.stopImmediatePropagation();
      }
    };
    node.addEventListener('process-layout', processLayout);
    node.addEventListener('click', click, true);
    return () => { node.removeEventListener('process-layout', processLayout); node.removeEventListener('click', click, true); };
  }, [enabled, scrollRef]);
}
