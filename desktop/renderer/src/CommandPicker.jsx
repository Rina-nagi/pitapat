import React, { useEffect, useRef } from 'react';
import Button from './Button.jsx';
import { executionLabel, filterCommands, listEmptyText, listFilterEmptyText, listUnknownText } from './commands.js';
import { isComposing } from './imeComposition.js';

// The picker always re-asks the backend on open (no cached list): `state` is
// 'loading' | { known, commands } | { error } from the latest fetch.
// Opened with the button, the top line is a real filter box (filterEditable);
// opened by typing `/`, the textarea drives and the top line only shows the filter.
export default function CommandPicker({ state, capabilities, filter, active, onHover, onPick, filterEditable = false, onFilterChange, onNavigate, onClose }) {
  const filterField = useRef(null);
  useEffect(() => { if (filterEditable) filterField.current?.focus(); }, [filterEditable]);
  const items = state && state !== 'loading' && !state.error && state.known
    ? filterCommands(state.commands, filter) : [];
  const filterKeyDown = event => {
    if (event.key === 'Escape') { event.preventDefault(); onClose?.(); return; }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (items.length) {
        event.preventDefault();
        onNavigate?.(event.key === 'ArrowDown' ? 1 : -1);
      }
      return;
    }
    if (event.key === 'Enter' && !isComposing(event)) {
      // The filter box never submits the composer's form: with matches Enter fills the
      // draft, without matches (empty/filtered out/loading/unknown list) it just stays.
      event.preventDefault();
      if (items.length) onPick(items[active] || items[0]);
    }
  };
  let body;
  if (state === 'loading') {
    body = <p className="command-picker-note">问小机要清单…</p>;
  } else if (state?.error) {
    body = <p className="command-picker-note">清单没拿到：{state.error}</p>;
  } else if (!state?.known) {
    body = <p className="command-picker-note">{listUnknownText(capabilities)}</p>;
  } else {
    body = items.length ? (
      <ul className="command-picker-list" role="listbox" aria-label="命令清单">
        {items.map((item, index) => (
          <li key={item.name}>
            <Button variant="menu" size="compact" type="button" role="option" aria-selected={index === active}
              className={`command-picker-item${index === active ? ' active' : ''}`}
              onMouseEnter={() => onHover(index)}
              onMouseDown={event => { event.preventDefault(); onPick(item); }}>
              <code>/{item.name}</code>
              {item.description ? <span className="command-picker-desc">{item.description}</span> : null}
              <em className={`command-picker-tag ${item.execution || 'unknown'}`}>{executionLabel(item.execution)}</em>
            </Button>
          </li>
        ))}
      </ul>
    ) : (
      <p className="command-picker-note">{state.commands.length ? listFilterEmptyText : listEmptyText}</p>
    );
  }
  return <div className="command-picker">
    <div className="command-picker-filter"><code>/</code>{filterEditable
      ? <input ref={filterField} className="command-picker-filter-input" value={filter} aria-label="筛选命令"
        onChange={event => onFilterChange?.(event.target.value)} onKeyDown={filterKeyDown} />
      : (filter || <span>打字筛一筛…</span>)}</div>
    {body}
    <p className="command-picker-hints">↑↓ 选　回车放进输入框　Esc 关掉</p>
  </div>;
}
