import React from 'react';
import './button.css';

export const buttonVariants = Object.freeze(['primary', 'secondary', 'ghost', 'danger', 'card', 'link', 'menu', 'disclosure', 'tab', 'row']);
export const buttonSizes = Object.freeze(['regular', 'compact']);

export default function Button({ variant = 'secondary', size = buttonSizes[0], busy = false, disabled, className = '', children, type = 'button', ...props }) {
  const tab = variant === 'tab';
  const selected = String(props['aria-selected']) === 'true';
  return <button {...props} type={type} className={`ui-button ${className}`} data-ui-control="button" data-variant={variant} data-size={size}
    role={tab ? 'tab' : props.role} tabIndex={tab ? (selected ? 0 : -1) : props.tabIndex}
    aria-selected={tab ? selected : props['aria-selected']} aria-busy={busy || undefined} disabled={disabled || busy}>
    {busy && <span aria-hidden="true">… </span>}{children}
    {variant === 'disclosure' && <span className="ui-button-caret" aria-hidden="true">▾</span>}
  </button>;
}
