import React from 'react';
import './layout.css';

const themeGaps = new Set(['1', '2', '3', '4', '6', '8']);

function Layout({ as: Tag = 'div', gap, className, kind, ...props }) {
  const validGap = (typeof gap === 'string' || typeof gap === 'number') && themeGaps.has(String(gap));
  if (gap != null && !validGap && import.meta.env?.DEV) throw new RangeError(`Unknown theme gap: ${String(gap)}`);
  return <Tag {...props} className={className ? `ui-layout ${className}` : 'ui-layout'} data-layout={kind} style={validGap ? { '--layout-gap': `var(--space-${gap})` } : undefined} />;
}

export function Stack(props) { return <Layout {...props} kind="stack" />; }
export function Row(props) { return <Layout {...props} kind="row" />; }
export function Grid(props) { return <Layout {...props} kind="grid" />; }
