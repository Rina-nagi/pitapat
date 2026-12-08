import React from 'react';
import Button from './Button.jsx';
import { ErrorState, LoadingState } from './StatusMessage.jsx';
import './older-edge.css';
export default function OlderEdge({ paging, onRetry }) {
  if (!paging) return null;
  if (paging.reading) return <div className="older-edge"><LoadingState as="span">正在读更早的…</LoadingState></div>;
  if (paging.failed) return <div className="older-edge older-edge-retry"><ErrorState as="span">读不到更早的，<Button variant="link" size="compact" className="older-edge-retry-button" type="button" onClick={onRetry}>点一下再试</Button></ErrorState></div>;
  if (paging.unsupported) return <div className="older-edge">这里读不到更早的</div>;
  if (paging.older === null) return <div className="older-edge">没有更早的了</div>;
  return null;
}
