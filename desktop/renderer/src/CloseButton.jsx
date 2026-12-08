import React from 'react';
import Icon from './Icon.jsx';
import './close-button.css';

export default function CloseButton({ iconSize, className, ...props }) {
  return <button type="button" {...props} className={className ? `close-button ${className}` : 'close-button'}><Icon name="close" size={iconSize} /></button>;
}
