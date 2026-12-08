import React from 'react';
import PageEnd from '../PageEnd.jsx';

export default function PageMore({ pages, text = '再看 50 条', className = 'board-page-more' }) {
  if (pages.nextCursor == null && !pages.moreLoading && !pages.moreError) return null;
  return <PageEnd enabled={false} className={className} nextCursor={pages.nextCursor} loading={pages.moreLoading} error={pages.moreError}
    onMore={pages.more} moreText={text} endText={null} errorText="后面的没读到。" loadingText="正在读后面的…" />;
}
