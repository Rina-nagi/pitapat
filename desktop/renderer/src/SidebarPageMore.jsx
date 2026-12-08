import React from 'react';
import PageEnd from './PageEnd.jsx';

export default function SidebarPageMore({ read, onMore }) {
  if (read.nextCursor == null && !read.moreLoading && !read.moreError) return null;
  return <PageEnd enabled={false} className="project-sidebar-more" nextCursor={read.nextCursor} loading={read.moreLoading} error={read.moreError || null}
    onMore={onMore} moreText="再看 50 条" endText={null} errorText="后面的没读到。" loadingText="正在读后面的…" />;
}
