import React, { useState } from 'react';
import Dialog from './Dialog.jsx';
import ConfirmDialog from './ConfirmDialog.jsx';
import Button from './Button.jsx';
import Field from './Field.jsx';
import SegmentedControl from './SegmentedControl.jsx';
import NameValueRow from './NameValueRow.jsx';
import { ErrorState } from './StatusMessage.jsx';
import { useSubmit } from './useSubmit.js';
import { PAIR_LEGEND, addPair, changeBody, checkDraft, createBody, draftFrom, emptyDraft, pairKind, saveFailure } from './externalMcpForm.js';
import { workspaceNames } from './externalMcpStatus.js';
import './mcp-settings.css';

const holdEnter = event => { if (event.key === 'Enter' && event.target.tagName === 'INPUT') event.preventDefault(); };

function deleteText(entry, workspaces) {
  const names = workspaceNames(entry.workspaceIds, workspaces), kind = pairKind(entry.type);
  const parts = [names.length && `工作区 ${names.join('、')} 将不能再用它`, entry[kind]?.some(item => item.filled) && `已填的${PAIR_LEGEND[kind]}一起删除`].filter(Boolean);
  return `${parts.join('，')}${parts.length ? '，' : ''}无法恢复。`;
}

function Pairs({ draft, errors, failure, disabled, onChange }) {
  const kind = pairKind(draft.type), legend = PAIR_LEGEND[kind], rows = draft[kind];
  const setRows = next => onChange({ [kind]: next }, kind);
  return <fieldset className="mcp-settings window-env-settings"><legend>{legend}</legend>
    {rows.map((row, index) => <NameValueRow key={row.id} idPrefix={`mcp-${kind}`} row={row} index={index} disabled={disabled} error={errors.pairs[index]} onChange={changes => setRows(rows.map(item => item.id === row.id ? { ...item, ...changes } : item))} onRemove={() => setRows(rows.filter(item => item.id !== row.id))} />)}
    {failure?.field === kind && <ErrorState>{failure.text}</ErrorState>}
    <div className="window-env-actions"><Button disabled={disabled} onClick={() => onChange(addPair(draft, kind), kind)}>{`添加${legend}`}</Button></div>
  </fieldset>;
}

function Picks({ draft, workspaces, here, failure, disabled, onChange }) {
  const toggle = (id, on) => onChange({ workspaceIds: on ? [...draft.workspaceIds, id] : draft.workspaceIds.filter(item => item !== id) }, 'workspaceIds');
  return <fieldset className="mcp-settings"><legend>工作区</legend>
    <div className="mcp-workspace-picks">{(workspaces || []).map(workspace => <label key={workspace.id}><input type="checkbox" checked={draft.workspaceIds.includes(workspace.id)} disabled={disabled} onChange={event => toggle(workspace.id, event.target.checked)} />{workspace.displayName || workspace.id}{workspace.id === here && <small>（当前）</small>}</label>)}</div>
    {['workspaceIds', 'workspaceId'].includes(failure?.field) && <ErrorState>{failure.text}</ErrorState>}
  </fieldset>;
}

function Fields({ draft, errors, failure, disabled, onChange }) {
  const shown = field => (draft.touched[field] && errors[field]) || (failure?.field === field ? failure.text : null);
  return <>
    <Field id="mcp-name" label="名字" value={draft.name} error={shown('name')} disabled={disabled} autoComplete="off" spellCheck={false} onChange={event => onChange({ name: event.target.value }, 'name')} />
    <div className="mcp-way-choice"><span id="mcp-way-label">连接方式</span><SegmentedControl aria-labelledby="mcp-way-label">
      <Button aria-pressed={draft.type === 'command'} disabled={disabled} onClick={() => onChange({ type: 'command' }, 'type')}>启动命令</Button>
      <Button aria-pressed={draft.type === 'url'} disabled={disabled} onClick={() => onChange({ type: 'url' }, 'type')}>网址</Button>
    </SegmentedControl></div>
    {draft.type === 'command' ? <>
      <Field id="mcp-command" label="启动命令" value={draft.command} error={shown('command')} disabled={disabled} autoComplete="off" spellCheck={false} onChange={event => onChange({ command: event.target.value }, 'command')} />
      <Field as="textarea" id="mcp-args" label="参数" rows={2} placeholder="一行一个" value={draft.args} error={shown('args')} disabled={disabled} spellCheck={false} onChange={event => onChange({ args: event.target.value }, 'args')} />
    </> : <Field id="mcp-url" label="网址" value={draft.url} error={shown('url')} disabled={disabled} autoComplete="off" spellCheck={false} onChange={event => onChange({ url: event.target.value }, 'url')} />}
  </>;
}

export default function ExternalMcpDialog({ client, entry, entries, workspaces, here, onSaved, onDeleted, onClose }) {
  const [draft, setDraft] = useState(() => entry ? draftFrom(entry) : emptyDraft(here));
  const [confirming, setConfirming] = useState(false), submit = useSubmit({ errorText: saveFailure });
  const busy = submit.pending, failure = submit.error;
  const { errors, valid } = checkDraft(draft, entries, entry?.id);
  const body = entry ? changeBody(draft, entry) : null;
  const ready = valid && !busy && (!entry || Object.keys(body).length > 0);
  const change = (patch, field) => { setDraft(current => ({ ...current, ...patch, touched: { ...current.touched, [field]: true } })); submit.setError(null); };
  const save = () => ready && submit.run(() => entry
    ? client.api(`/api/mcp/external/${encodeURIComponent(entry.id)}`, { method: 'PATCH', body })
    : client.api('/api/mcp/external', { method: 'POST', body: createBody(draft) }), { onSuccess: reply => onSaved(reply.entries, draft.name) });
  const remove = () => submit.run(() => client.api(`/api/mcp/external/${encodeURIComponent(entry.id)}`, { method: 'DELETE' }), { onSuccess: reply => onDeleted(reply.entries, entry.name) });
  const close = () => { if (!busy) onClose(); };
  const parts = { draft, errors, failure, disabled: busy, onChange: change };
  return <><Dialog className="mcp-edit-dialog" title={entry ? `编辑「${entry.name}」` : '添加 MCP'} titleId="mcp-edit-title" closeLabel="关闭" closeDisabled={busy} onCloseRequest={close} onKeyDown={holdEnter}
    actions={<><Button disabled={busy} onClick={close}>取消</Button><Button variant="primary" busy={busy && !confirming} disabled={!ready} onClick={save}>{entry ? '保存' : '添加'}</Button></>}>
    <Fields {...parts} />
    <Pairs {...parts} />
    <Picks {...parts} workspaces={workspaces} here={here} />
    {failure && !failure.field && !confirming && <ErrorState>{failure.text}</ErrorState>}
    {entry && <div className="settings-archive-action"><Button variant="danger" disabled={busy} onClick={() => { submit.setError(null); setConfirming(true); }}>删除此 MCP</Button></div>}
  </Dialog>
  {confirming && <ConfirmDialog title={`删除「${entry.name}」？`} titleId="mcp-delete-title" confirmLabel="删除" confirmDisabled={busy} cancelDisabled={busy} onConfirm={remove} onCloseRequest={() => { if (!busy) { setConfirming(false); submit.setError(null); } }}>
    <p>{deleteText(entry, workspaces)}</p>
    {failure && <ErrorState>{failure.text}</ErrorState>}
  </ConfirmDialog>}</>;
}
