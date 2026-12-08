import React from 'react';
import Button from '../Button.jsx';

export default function UngroupedCard({ items, onOpen }) {
  if (!items.lineCount && !items.orders.length) return null;
  return <Button variant="card" className="project-card ungrouped-card" onClick={onOpen}>
    <h3>未分组</h3>
    <p>{items.lineCount} 条线、{items.orders.length} 张单没挂项目 · 点进去看是哪几条</p>
  </Button>;
}
