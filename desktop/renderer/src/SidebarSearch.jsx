import React, { useEffect, useRef, useSyncExternalStore } from 'react';
import Icon from './Icon.jsx';
import CloseButton from './CloseButton.jsx';
import SidebarSearchResults from './SidebarSearchResults.jsx';
import { isShortcut, shortcutLabel } from './shortcutKey.js';
import { isComposing } from './imeComposition.js';
import './sidebar-search.css';

export default function SidebarSearch({ search, directory, devices, active, onOpenHit, onOpenWindow, onDevicePage, children }) {
  const state = useSyncExternalStore(search.subscribe, search.snapshot);
  const field = useRef(null);
  useEffect(() => {
    if (!active) return;
    const focus = event => {
      if (!isShortcut(event, 'k')) return;
      event.preventDefault();
      field.current?.focus();
      field.current?.select();
    };
    window.addEventListener('keydown', focus);
    return () => window.removeEventListener('keydown', focus);
  }, [active]);
  const searching = state.query !== '';
  const clear = () => { search.search(''); field.current?.focus(); };
  const keyDown = event => {
    if (event.key !== 'Escape' || isComposing(event) || !state.text) return;
    event.preventDefault();
    event.stopPropagation();
    search.search('');
  };
  return <>
    <div className="sidebar-search" role="search">
      <Icon name="search" size={15} />
      <input ref={field} type="search" aria-label="搜窗口和聊天记录" placeholder="搜索" value={state.text} onChange={event => search.search(event.target.value)} onKeyDown={keyDown} />
      {state.text ? <CloseButton className="sidebar-search-clear" iconSize={12} aria-label="清空搜索" onClick={clear} /> : <kbd className="sidebar-search-key">{shortcutLabel('k')}</kbd>}
    </div>
    {searching ? <SidebarSearchResults state={state} search={search} directory={directory} devices={devices} onOpenHit={onOpenHit} onOpenWindow={onOpenWindow} onDevicePage={onDevicePage} /> : children}
  </>;
}
