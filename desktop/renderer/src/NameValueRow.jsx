import React from 'react';
import { TrashIcon } from '@phosphor-icons/react/dist/csr/Trash';
import Button from './Button.jsx';
import IconButton from './IconButton.jsx';
import Tooltip from './Tooltip.jsx';
import Field from './Field.jsx';
import { ErrorState } from './StatusMessage.jsx';
import './window-settings.css';

export default function NameValueRow({ idPrefix, row, index, disabled, error, onChange, onRemove }) {
  const saved = !!row.saved;
  return <div className="window-setting-row window-env-row">
    <Field id={`${idPrefix}-name-${row.id}`} label={`名字 ${index + 1}`} value={row.name} disabled={disabled} autoComplete="off" spellCheck={false} onChange={event => onChange({ name: event.target.value })} />
    <Field id={`${idPrefix}-value-${row.id}`} label={`值 ${index + 1}`} type={row.shown ? 'text' : 'password'} value={row.value} placeholder={saved && row.filled ? '已填 · 留空不改' : undefined} disabled={disabled} autoComplete="off" spellCheck={false} onChange={event => onChange({ value: event.target.value })} />
    <div className="window-env-actions">
      {!saved && <Button size="compact" disabled={disabled} aria-pressed={row.shown} onClick={() => onChange({ shown: !row.shown })}>{row.shown ? '遮住' : '显示'}</Button>}
      <Tooltip text="删除"><IconButton size="compact" aria-label={`删除第 ${index + 1} 项`} disabled={disabled} onClick={onRemove}><TrashIcon size={16} aria-hidden="true" /></IconButton></Tooltip>
    </div>
    {error && <div className="window-env-feedback"><ErrorState>{error}</ErrorState></div>}
  </div>;
}
