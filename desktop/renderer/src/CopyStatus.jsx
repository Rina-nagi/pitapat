import React from 'react';
import './copy-status.css';

export default function CopyStatus({ children }) {
  return <span className="copy-status" role="status">{children}</span>;
}
