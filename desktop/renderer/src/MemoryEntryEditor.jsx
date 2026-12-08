import React, { useCallback, useRef, useState } from 'react';
import { EmptyState, ErrorState, LoadingState } from './StatusMessage.jsx';
import Field from './Field.jsx';
import Button from './Button.jsx';
import { memoryBonusScales, memoryError, memoryKeyGroups, memoryTitle } from './memoryEntryPresentation.js';
import { holdComposingEnter, isComposing } from './imeComposition.js';
import { usePagedSelection } from './pagedSelection.js';
import { useSubmit } from './useSubmit.js';

const lines = value => value.split(/\r?\n/).map(word => word.trim()).filter(Boolean);
const normalizeLink = ({ to, label, why }) => ({ to, label: label?.trim() || null, why: why.trim() });

const linkRows = page => page.entries;
const linkKey = row => row.id;

function useLinkedTargets(readLinked, entry, entriesById) {
  const [missing] = useState(() => (entry.links || []).map(link => link.to).filter(id => !entriesById?.has(id)).join(','));
  const read = useCallback(async (_cursor, signal) => {
    const { entries } = await readLinked(missing, signal);
    return { entries, nextCursor: null };
  }, [readLinked, missing]);
  return usePagedSelection(read, linkRows, linkKey, !!readLinked && !!missing);
}

function useLinkTargets(readTargets, entry, entriesById, links, knownTargets) {
  const [draft, setDraft] = useState(''), [submitted, setSubmitted] = useState(null);
  const picks = useRef(new Map());
  const read = useCallback(async (_cursor, signal) => {
    const page = await readTargets(submitted.q, signal);
    return { entries: page.entries, nextCursor: null };
  }, [readTargets, submitted]);
  const { data, error, loading } = usePagedSelection(read, linkRows, linkKey, !!readTargets && !!submitted);
  const targets = new Map((data?.rows || []).filter(item => item.workspaceId === entry.workspaceId && item.id !== entry.id).map(item => [item.id, item]));
  for (const { to } of links) {
    const target = picks.current.get(to) ?? entriesById?.get(to) ?? knownTargets?.find(item => item.id === to);
    if (target) targets.set(to, target);
  }
  return { targets, draft, loading, error, submitted,
    keep: id => { if (targets.has(id)) picks.current.set(id, targets.get(id)); },
    change: value => { setDraft(value); if (!value) setSubmitted(null); },
    submit: event => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      if (!isComposing(event) && readTargets) setSubmitted(draft.trim() ? { q: draft.trim() } : null);
    },
  };
}

export default function MemoryEntryEditor({ entry, entriesById, readTargets, readLinked, onSave, onCancel, busy: parentBusy }) {
  const [draft, setDraft] = useState(() => Object.fromEntries(['content', 'title', 'focus', 'happenedAt', 'quote', ...memoryKeyGroups.map(group => group.field)].map(field => [field, Array.isArray(entry[field]) ? entry[field].join('\n') : entry[field] || ''])));
  const originalTopics = entry.topics || [];
  const [topics, setTopics] = useState(() => originalTopics.join('\n'));
  const [scales, setScales] = useState(() => Object.fromEntries(memoryBonusScales.map(({ field }) => [field, entry[field] ?? null])));
  const [links, setLinks] = useState(() => (entry.links || []).map(({ to, label, why }, key) => ({ key, to, label: label ?? '', why })));
  const nextLink = useRef(links.length);
  const { pending, error, run } = useSubmit({ errorText: memoryError }), busy = parentBusy || pending;
  const change = field => event => setDraft(current => ({ ...current, [field]: event.target.value }));
  const setScale = (field, value) => setScales(current => ({ ...current, [field]: value }));
  const setLink = (key, field, value) => setLinks(current => current.map(link => link.key === key ? { ...link, [field]: value } : link));
  const addLink = () => {
    const key = nextLink.current++;
    setLinks(current => current.length < 8 ? [...current, { key, to: null, label: '', why: '' }] : current);
  };
  const linked = useLinkedTargets(readLinked, entry, entriesById);
  const targetSearch = useLinkTargets(readTargets, entry, entriesById, links, linked.data?.rows);
  const targets = [...targetSearch.targets.values()];
  const chooseTarget = (key, value) => {
    const id = value === '' ? null : Number(value);
    targetSearch.keep(id);
    setLink(key, 'to', id);
  };
  const save = event => {
    event.preventDefault();
    if (busy) return;
    return run(() => {
      const patch = { ...draft, ...Object.fromEntries(memoryKeyGroups.map(group => [group.field, lines(draft[group.field])])) };
      for (const field of Object.keys(patch)) if (JSON.stringify(patch[field]) === JSON.stringify(entry[field] ?? '')) delete patch[field];
      for (const [field, value] of Object.entries(scales)) if (value !== (entry[field] ?? null)) patch[field] = value;
      if (topics !== originalTopics.join('\n')) {
        const topicValues = lines(topics);
        if (JSON.stringify(topicValues) !== JSON.stringify(originalTopics)) patch.topics = topicValues.length ? topicValues : null;
      }
      const linkValues = links.map(normalizeLink);
      if (JSON.stringify(linkValues) !== JSON.stringify((entry.links || []).map(normalizeLink))) patch.links = linkValues.length ? linkValues : null;
      return onSave(patch, linkValues.map(({ to }) => targetSearch.targets.get(to)).filter(Boolean));
    });
  };
  const prefix = `memory-edit-${entry.id}`;
  return <form className="memory-editor" onSubmit={save} onKeyDown={holdComposingEnter}>
    <h3>修改条目</h3>
    <div className="memory-editor-grid"><Field id={`${prefix}-title`} label="标题" value={draft.title} disabled={busy} onChange={change('title')} /><Field id={`${prefix}-focus`} label="Focus · 这条记忆的重心" value={draft.focus} disabled={busy} onChange={change('focus')} /></div>
    <Field as="textarea" id={`${prefix}-content`} label="正文" rows={5} value={draft.content} disabled={busy} onChange={change('content')} />
    <details className="memory-editor-original">
      <summary>原话、日期和钥匙</summary>
      <div className="memory-editor-original-fields">
        <Field id={`${prefix}-happenedAt`} label="发生时间" hint="保留原来的日期写法，也可以留空。" value={draft.happenedAt} disabled={busy} onChange={change('happenedAt')} />
        <Field as="textarea" id={`${prefix}-quote`} label="原话" rows={3} value={draft.quote} disabled={busy} onChange={change('quote')} />
        <div className="memory-editor-keys">{memoryKeyGroups.map(group => <Field key={group.field} as="textarea" id={`${prefix}-${group.field}`} label={group.title} hint={`一行一个。${group.hint}`} rows={3} value={draft[group.field]} disabled={busy} onChange={change(group.field)} />)}</div>
      </div>
    </details>
    <section className="memory-bonus">
      <h3>加成信息 <span className="memory-help">· 都可以不填</span></h3>
      <Field as="textarea" id={`${prefix}-topics`} label="话题" hint="一行一个，最多 8 个，每个 1～30 字。" rows={2} value={topics} disabled={busy} onChange={event => setTopics(event.target.value)} />
      <div className="memory-bonus-scales">{memoryBonusScales.map(({ field, title, low, high, min }) => {
        const value = scales[field], id = `${prefix}-${field}`;
        return <div className="memory-bonus-scale" key={field}>
          {value === null ? <>
            <strong>{title}</strong>
            <div className="memory-bonus-scale-actions"><span className="memory-help">未填写</span><Button size="compact" variant="ghost" aria-label={`填写${title}`} disabled={busy} onClick={() => setScale(field, (min + 1) / 2)}>填写</Button></div>
          </> : <>
            <label htmlFor={id}>{title}</label>
            <input className="memory-bonus-range" type="range" id={id} min={min} max={1} step="any" value={value} aria-describedby={`${id}-ends`} disabled={busy} onChange={event => setScale(field, Number(event.target.value))} />
            <div className="memory-bonus-ends memory-help" id={`${id}-ends`}><span>{low}</span><span>{high}</span></div>
            <div className="memory-bonus-scale-actions"><output htmlFor={id} className="memory-help">{value}</output><Button size="compact" variant="ghost" aria-label={`清空${title}`} disabled={busy} onClick={() => setScale(field, null)}>清空</Button></div>
          </>}
        </div>;
      })}</div>
      <h3>连线</h3>
      {linked.loading && <LoadingState>正在读取已有连线…</LoadingState>}
      {linked.error && <ErrorState>已有连线没能读到，请重新打开修改。{memoryError(linked.error)}</ErrorState>}
      {linked.data && links.some(link => link.to !== null && !targetSearch.targets.has(link.to)) && <ErrorState>有连线目标已不在库里，可以移除或改连。</ErrorState>}
      <Field type="search" id={`${prefix}-target-search`} label="搜索连线目标" placeholder="标题、正文、focus 或钥匙，按回车搜索" value={targetSearch.draft} maxLength={200} disabled={busy || !readTargets} onChange={event => targetSearch.change(event.target.value)} onKeyDown={targetSearch.submit} />
      {targetSearch.loading && <LoadingState>正在寻找条目…</LoadingState>}
      {targetSearch.error && <ErrorState>{memoryError(targetSearch.error)}</ErrorState>}
      {targetSearch.submitted && !targetSearch.loading && !targetSearch.error && !targets.length && <EmptyState>没有找到可连的条目。</EmptyState>}
      {links.map((link, index) => {
        const id = `${prefix}-link-${link.key}`;
        return <div className="memory-bonus-link-row" key={link.key} role="group" aria-label={`连线 ${index + 1}`}>
          <Field as="select" id={`${id}-to`} label="连到哪条" value={link.to ?? ''} disabled={busy} required onChange={event => chooseTarget(link.key, event.target.value)}>
            <option value="">选择条目</option>
            {targets.map(target => <option key={target.id} value={target.id} disabled={links.some(other => other.key !== link.key && other.to === target.id)}>{memoryTitle(target)} · #{target.id}</option>)}
          </Field>
          <Field id={`${id}-label`} label="叫它什么（可空）" value={link.label} disabled={busy} onChange={event => setLink(link.key, 'label', event.target.value)} />
          <Field id={`${id}-why`} label="为什么连" value={link.why} required disabled={busy} onChange={event => setLink(link.key, 'why', event.target.value)} />
          <Button disabled={busy} aria-label={`移除连线 ${index + 1}`} onClick={() => setLinks(current => current.filter(item => item.key !== link.key))}>移除</Button>
        </div>;
      })}
      <p className="memory-help">只连同一工作区，最多 8 条。名字最多 20 字，为什么连 1～120 字。</p>
      <div className="memory-actions"><Button disabled={busy || !readTargets || links.length >= 8 || !targets.some(target => !links.some(link => link.to === target.id))} onClick={addLink}>加一条连线</Button></div>
    </section>
    {error && <ErrorState>{error}</ErrorState>}
    <div className="memory-actions"><Button type="submit" variant="primary" busy={busy}>保存</Button><Button disabled={busy} onClick={() => { if (!busy) onCancel(); }}>取消</Button></div>
  </form>;
}
