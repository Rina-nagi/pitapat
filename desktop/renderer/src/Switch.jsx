import React from 'react';
import './switch.css';

export default function Switch({ className = '', ...props }) {
  return <button {...props} type="button" role="switch" className={`ui-switch ${className}`} data-ui-control="switch"><span className="ui-switch-track" aria-hidden="true" /></button>;
}
