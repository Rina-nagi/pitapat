import React from 'react';
import TabList from './TabList.jsx';
import Button from './Button.jsx';
import './settings-tabs.css';

export default function SettingsTabs({ idPrefix, label, sections, current, onSelect, note, orientation = 'vertical', children }) {
  const title = sections.find(([id]) => id === current)?.[1];
  return <>
    <TabList className="settings-tabs" aria-label={label} aria-orientation={orientation}>
      {sections.map(([id, text]) => <Button key={id} id={`${idPrefix}-tab-${id}`} variant="ghost" role="tab" aria-selected={current === id} aria-controls={`${idPrefix}-panel-${id}`} tabIndex={current === id ? 0 : -1} onFocus={() => onSelect(id)} onClick={() => onSelect(id)}>{text}</Button>)}
    </TabList>
    <div className="settings-tab-pages">
      <header className="settings-tab-heading"><h3>{title}</h3>{note && <p>{note}</p>}</header>
      {children}
    </div>
  </>;
}
