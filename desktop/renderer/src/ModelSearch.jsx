import React, { useState } from 'react';
import Field from './Field.jsx';
import { EmptyState } from './StatusMessage.jsx';
import './model-search.css';

const searchFrom = 11;

export function useModelSearch(leading, models, scope) {
  const [typed, setTyped] = useState({ scope, query: '' });
  if (typed.scope !== scope) setTyped({ scope, query: '' });
  const searchable = models.length >= searchFrom;
  const query = searchable && typed.scope === scope ? typed.query : '';
  const needle = query.trim().toLowerCase();
  const entries = [...leading, ...models];
  const shown = needle ? entries.filter(item => `${item.name || ''}\n${item.id}`.toLowerCase().includes(needle)) : entries;
  return { searchable, query, shown, empty: !!needle && !shown.length, setQuery: value => setTyped({ scope, query: value }) };
}

export default function ModelSearch({ id, search, disabled, children }) {
  return <div className="model-search">
    {search.searchable && <Field type="search" id={id} aria-label="搜索型号" placeholder="搜索型号" value={search.query} disabled={disabled} onChange={event => search.setQuery(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); } }} />}
    {search.empty ? <EmptyState>没有匹配的型号</EmptyState> : children}
  </div>;
}
