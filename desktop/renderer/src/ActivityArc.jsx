import React from 'react';
import { CircleNotchIcon } from '@phosphor-icons/react/dist/csr/CircleNotch';

export default function ActivityArc({ animated, arc = true, trace = false }) {
  return <span className={`${trace ? 'trace-spinner' : 'activity-mark'}${animated ? ' is-spinning' : ''}${arc ? ' activity-arc' : ''}`} aria-hidden={trace ? undefined : true} aria-label={trace ? '运行中' : undefined}>
    {arc ? <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="6" pathLength="100" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
    </svg> : <CircleNotchIcon size={16} weight="light" />}
  </span>;
}
