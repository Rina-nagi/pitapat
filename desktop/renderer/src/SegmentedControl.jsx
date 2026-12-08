import React from 'react';
import './segmented-control.css';

export default function SegmentedControl({ className = '', pill = false, children, ...props }) {
  return <div {...props} role="group" className={`ui-segmented${pill ? ' ui-segmented-pill' : ''} ${className}`} data-ui-control="segmented">{children}</div>;
}
