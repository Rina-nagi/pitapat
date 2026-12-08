import React from 'react';
import ContextUsage from './ContextUsage.jsx';
import { byteSize } from './byteSize.js';

export default function UsageSummary({ context, children }) {
  return <div className="conversation-usage-summary">{children}<ContextUsage context={context} /><span>Session: {context?.sessionBytes == null ? '—' : byteSize(context.sessionBytes)}</span></div>;
}
