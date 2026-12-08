import React, { useEffect, useRef, useState } from 'react';
import { LoadingState, ErrorState } from './StatusMessage.jsx';
import Button from './Button.jsx';
import Field from './Field.jsx';
import './window-settings.css';
import { validateWindowEnvRows } from './windowEnvRules.js';
import { createWindowEnvStore, readEnv, safeMessage } from './windowEnvStore.js';
import { useSubmitEach } from './useSubmit.js';

export default function WindowEnvSettings({ client, windowId, disabled, onSavingChange }) {
  const [rules, setRules] = useState(null), [rows, setRows] = useState([]), [saved, setSaved] = useState(null);
  const [loading, setLoading] = useState(true), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const { isPending, run } = useSubmitEach(), busy = isPending('env');
  const sequence = useRef(0), current = useRef(null);
  const toRows = env => Object.entries(env).map(([name, value]) => ({ id: ++sequence.current, name, value, shown: false }));
  useEffect(() => {
    const reader = createWindowEnvStore(client, windowId);
    current.current = reader;
    setRules(null); setRows([]); setSaved(null); setError(''); setNotice('');
    reader.subscribe(({ loading, data, error }) => {
      setLoading(loading); setError(error);
      if (!loading && data) { setRules(data.rules); setSaved(data.env); setRows(toRows(data.env)); }
    });
    reader.read();
    return () => { current.current = null; reader.dispose(); };
  }, [client, windowId]);
  const validation = rules ? validateWindowEnvRows(rows, rules) : null;
  const dirty = saved !== null && (rows.length !== Object.keys(saved).length || rows.some(row => !Object.hasOwn(saved, row.name) || saved[row.name] !== row.value));
  const locked = disabled || busy;
  const changeRow = (id, changes) => { if (!locked) { setRows(rows.map(row => row.id === id ? { ...row, ...changes } : row)); setError(''); setNotice(''); } };
  const save = () => {
    if (disabled || isPending('env') || !dirty || !validation?.valid || !onSavingChange(true)) return;
    const request = current.current, values = [...Object.values(saved), ...rows.map(row => row.value)];
    return run('env', async () => {
      setError(''); setNotice('');
      const result = await client.api(`/api/agents/${encodeURIComponent(windowId)}/env`, { method: 'PUT', body: { env: Object.fromEntries(rows.map(row => [row.name, row.value])) } });
      return { env: readEnv(result.env), restart: result.restart };
    }, { onSuccess: ({ env, restart }) => {
      if (current.current !== request) return;
      setSaved(env); setRows(toRows(env));
      const queued = restart.filter(window => window.queued === true).length;
      setNotice(restart.length ? `已保存。开着的窗口会重起用上新的，没开着的下次起来就带上。${queued ? `其中 ${queued} 只正忙，等这一轮做完再重起。` : ''}` : '已保存。');
    }, onError: failure => { if (current.current === request) setError(safeMessage(failure, values) || '环境变量未能保存，请重试。'); } }).finally(() => onSavingChange(false));
  };
  return <fieldset className="mcp-settings window-env-settings"><legend>环境变量</legend>
    <p className="settings-save-note">这个工作区在这台电脑上的窗口都会带上（主窗、副窗一起）。改了以后开着的窗口会重起，正忙的等这一轮做完。</p>
    {loading && <LoadingState>正在读取…</LoadingState>}
    {!loading && rules && <>
      {rows.map((row, index) => <div className="window-setting-row window-env-row" key={row.id}>
        <Field id={`window-env-name-${row.id}`} label={`名字 ${index + 1}`} value={row.name} disabled={locked} autoComplete="off" spellCheck={false} onChange={event => changeRow(row.id, { name: event.target.value })} />
        <Field id={`window-env-value-${row.id}`} label={`值 ${index + 1}`} type={row.shown ? 'text' : 'password'} value={row.value} disabled={locked} autoComplete="off" spellCheck={false} onChange={event => changeRow(row.id, { value: event.target.value })} />
        <div className="window-env-actions"><Button size="compact" disabled={locked} aria-pressed={row.shown} onClick={() => changeRow(row.id, { shown: !row.shown })}>{row.shown ? '遮住' : '显示'}</Button><Button size="compact" disabled={locked} onClick={() => { if (!locked) { setRows(rows.filter(item => item.id !== row.id)); setError(''); setNotice(''); } }}>删掉</Button></div>
        {validation.errors[index] && <div className="window-env-feedback"><ErrorState>{validation.errors[index]}</ErrorState></div>}
      </div>)}
      {validation.error && <ErrorState>{validation.error}</ErrorState>}
      <div className="window-env-actions"><Button disabled={locked || rows.length >= rules.maxEntries} onClick={() => { if (!locked && rows.length < rules.maxEntries) { setRows([...rows, { id: ++sequence.current, name: '', value: '', shown: false }]); setError(''); setNotice(''); } }}>加一项</Button><Button variant="primary" disabled={locked || !dirty || !validation.valid} onClick={save}>保存环境变量</Button></div>
      {rows.length >= rules.maxEntries && <p className="settings-save-note">最多 {rules.maxEntries} 项，删掉一项后才能再加。</p>}
    </>}
    {error && <ErrorState>{error}</ErrorState>}
    {busy ? <LoadingState>正在保存环境变量…</LoadingState> : <p className="settings-save-note" role="status">{notice}</p>}
  </fieldset>;
}
