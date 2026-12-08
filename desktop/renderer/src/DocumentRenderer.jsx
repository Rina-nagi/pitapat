import React, { useLayoutEffect, useRef, useState } from 'react';
import { ErrorState } from './StatusMessage.jsx';
import { drawDiagram, safeMarkdown } from './markdownRender.js';
import './document.css';

export default function DocumentRenderer({ markdown, title }) {
  const root = useRef(null), scroll = useRef(null), generation = useRef(0);
  const [error, setError] = useState('');
  useLayoutEffect(() => {
    const element = root.current, viewport = scroll.current, revision = ++generation.current, cleanups = [];
    let active = true; setError('');
    const position = { top: viewport.scrollTop, left: viewport.scrollLeft };
    const detailKey = (node, occurrences) => {
      const label = node.querySelector('summary')?.textContent || '';
      const occurrence = occurrences.get(label) || 0; occurrences.set(label, occurrence + 1); return `${label}:${occurrence}`;
    };
    const occurrences = new Map(), opened = new Map([...element.querySelectorAll('details')].map(node => [detailKey(node, occurrences), node.open]));
    try { element.replaceChildren(safeMarkdown(markdown)); }
    catch { setError('这份文档暂时无法显示。'); return; }
    occurrences.clear(); for (const node of element.querySelectorAll('details')) { const key = detailKey(node, occurrences); if (opened.has(key)) node.open = opened.get(key); }
    const restore = () => { viewport.scrollTop = position.top; viewport.scrollLeft = position.left; };
    restore();
    // A refresh may change image heights. Restore once more after rendering,
    // unless the user has moved in the meantime.
    let moved = false; const touched = () => { moved = true; };
    viewport.addEventListener('wheel', touched, { passive: true }); viewport.addEventListener('pointerdown', touched); viewport.addEventListener('keydown', touched);
    const render = async () => {
      for (const code of element.querySelectorAll('pre > code.language-mermaid')) {
        const holder = document.createElement('div'); holder.className = 'diagram-container'; code.parentElement.replaceWith(holder);
        holder.textContent = '正在画图…';
        try {
          const dispose = await drawDiagram(code.textContent, holder);
          if (!active || revision !== generation.current) dispose(); else cleanups.push(dispose);
        } catch (error) { if (active) { holder.className += ' diagram-error'; holder.textContent = `图未能显示：${error.message}`; } }
        if (!active) break;
      }
      if (active && !moved) restore();
    };
    render();
    return () => { active = false; generation.current++; cleanups.forEach(fn => fn()); viewport.removeEventListener('wheel', touched); viewport.removeEventListener('pointerdown', touched); viewport.removeEventListener('keydown', touched); };
  }, [markdown]);
  return <div ref={scroll} className="document-scroll" tabIndex={0} aria-label={title}>{error && <ErrorState>{error}</ErrorState>}<article ref={root} className="document-markdown" /></div>;
}
