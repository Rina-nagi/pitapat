import React from 'react';
import { buttonSizes } from './Button.jsx';
import './icon-button.css';

export default function IconButton({ className = '', children, type = 'button', size = buttonSizes[0], ...props }) {
  return <button {...props} type={type} className={`ui-icon-button ${className}`} data-ui-control="icon-button" data-size={size}>{children}</button>;
}
