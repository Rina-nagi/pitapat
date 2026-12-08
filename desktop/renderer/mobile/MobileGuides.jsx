import React, { useState } from 'react';
import SegmentedControl from '../src/SegmentedControl.jsx';
import Button from '../src/Button.jsx';
import DocumentRenderer from '../src/DocumentRenderer.jsx';
import { userGuides } from '../src/userGuides.js';

const titleOf = guide => guide.name.replace(/\.md$/, '');

export default function MobileGuides() {
  const [selected, setSelected] = useState(userGuides[0].id);
  const guide = userGuides.find(item => item.id === selected);
  return <section className="mobile-guides mobile-page" aria-label="用户指南">
    <SegmentedControl aria-label="选一份指南">{userGuides.map(item => <Button key={item.id} aria-pressed={selected === item.id} onClick={() => setSelected(item.id)}>{titleOf(item)}</Button>)}</SegmentedControl>
    <DocumentRenderer key={guide.id} markdown={guide.markdown} title={guide.name} />
  </section>;
}
