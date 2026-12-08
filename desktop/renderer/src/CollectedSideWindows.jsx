import React, { useState } from 'react';
import Button from './Button.jsx';
import { groupCardRows } from './GroupCard.jsx';
import './side-windows.css';

export default function CollectedSideWindows({ count, children }) {
  const [open, setOpen] = useState(false);
  if (!count) return null;
  return <section className="collected-side-windows">
    <Button variant="ghost" className="collected-side-toggle" aria-expanded={open} onClick={() => setOpen(value => !value)}>已收起 · {count}</Button>
    {open && <div className={`collected-side-list ${groupCardRows}`}>{children}</div>}
  </section>;
}
