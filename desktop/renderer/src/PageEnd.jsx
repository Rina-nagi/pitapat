import React, { useEffect, useRef } from 'react';
import Button from './Button.jsx';
import { ErrorState, LoadingState } from './StatusMessage.jsx';

export default function PageEnd({ nextCursor, enabled = true, loading, retained, error, onMore, className,
  loadingText = '加载中…', errorText, moreText = '加载更多', endText = '到头了' }) {
  const end = useRef(null);
  useEffect(() => {
    if (!enabled || retained || loading || error || nextCursor == null || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) onMore();
    });
    observer.observe(end.current);
    return () => observer.disconnect();
  }, [enabled, retained, loading, error, nextCursor, onMore]);
  const action = text => <Button type="button" size="compact" variant="ghost" onClick={onMore}>{text}</Button>;
  return <div ref={end} className={className}>{retained ? ' ' : loading ? <LoadingState as="span">{loadingText}</LoadingState>
    : error ? <ErrorState as="span">{errorText && <>{errorText} </>}{action('再读一次')}</ErrorState>
    : nextCursor == null ? endText : moreText && action(moreText)}</div>;
}
