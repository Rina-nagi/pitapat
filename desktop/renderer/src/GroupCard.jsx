import React from 'react';
import './group-card.css';

export const groupCardRows = 'group-card-rows';

export default function GroupCard({ avatars = false, className = '', children, ...props }) {
  return <div {...props} className={['group-card', avatars && 'with-avatars', className].filter(Boolean).join(' ')}>{children}</div>;
}
