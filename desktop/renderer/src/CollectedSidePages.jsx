import React, { useEffect, useRef } from 'react';
import PageEnd from './PageEnd.jsx';
import { useCollectedPages } from './sideDirectory.js';
import { collectedPageRows } from './sideWindows.js';

export default function CollectedSidePages({ api, directory, workspace, count, agents, sides, renderRow }) {
  const pages = useCollectedPages(api, directory, workspace);
  const shown = useRef(count);
  useEffect(() => {
    if (count > shown.current) pages.reload();
    shown.current = count;
  }, [count, pages.reload]);
  return <>
    {collectedPageRows(pages.rows, agents, sides).map(renderRow)}
    {(pages.loading || pages.error || pages.nextCursor != null) && <PageEnd className="collected-side-end" nextCursor={pages.nextCursor} loading={pages.loading} error={pages.error} onMore={pages.more} moreText={null} errorText="已收起的副窗没读到。" />}
  </>;
}
