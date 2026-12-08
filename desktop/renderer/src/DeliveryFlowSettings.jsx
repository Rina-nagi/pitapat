import React, { useEffect, useRef, useState } from 'react';
import Button from './Button.jsx';
import { EmptyState, ErrorState, LoadingState } from './StatusMessage.jsx';
import { useSubmit } from './useSubmit.js';
import { createDeliveryFlowReader } from './deliveryFlowReads.js';
import { createConversationSelectionReader } from './conversationSelectionReader.js';
import DeliveryFlowFields from './DeliveryFlowFields.jsx';
import DeliveryFlowLine from './DeliveryFlowLine.jsx';
import DeliveryFlowProjectDialog from './DeliveryFlowProjectDialog.jsx';
import { deliveryFlowError, flowCells, flowComplete, flowStamp } from './deliveryFlow.js';
import './delivery-flow.css';

export default function DeliveryFlowSettings({ api, workspaces, disabled }) {
  const [view, setView] = useState({ data: null, error: null }), [draft, setDraft] = useState(null), [target, setTarget] = useState(null);
  const [projects, setProjects] = useState(null), [projectsError, setProjectsError] = useState('');
  const owner = useRef(null), submit = useSubmit({ errorText: deliveryFlowError });
  useEffect(() => {
    const reader = createDeliveryFlowReader(api, !disabled);
    owner.current = reader; setView(reader.snapshot()); setDraft(null); setTarget(null); setProjects(null); setProjectsError('');
    reader.subscribe(setView); reader.read();
    const projectsReader = createConversationSelectionReader(api, signal => api('/api/projects', { signal }), { failure: deliveryFlowError });
    if (!disabled) projectsReader.start(({ data, error }) => { setProjects(data); setProjectsError(error); });
    return () => { projectsReader.dispose(); reader.dispose(); owner.current = null; };
  }, [api, disabled]);
  const data = view.data, value = draft || flowCells(data?.default);
  const save = () => {
    const reader = owner.current;
    return submit.run(async () => {
      try { await reader.save(value); } catch (error) { if (owner.current === reader) throw error; }
    }, { onSuccess: () => { if (owner.current === reader) setDraft(null); } });
  };
  const reset = () => { setDraft(null); submit.setError(null); };
  const read = () => owner.current?.read();
  return <section className="settings-section delivery-flow-settings" aria-labelledby="delivery-flow-title"><h2 id="delivery-flow-title">交付流程</h2>
    {!data && !view.error && <LoadingState>{disabled ? '连接恢复后再读取交付流程。' : '正在读取交付流程…'}</LoadingState>}
    {view.error && <><ErrorState>交付流程没能读到，这不代表还没定。{deliveryFlowError(view.error)}</ErrorState><p className="delivery-flow-note">连接恢复后再试；现在不会覆盖原来的设置。</p><Button onClick={read} disabled={disabled || submit.pending}>重新读取</Button></>}
    {data && <><h3>默认</h3>{data.default ? <p className="delivery-flow-note">{flowStamp(data.default, workspaces)}</p> : <p>主 agent 头一回派单时会来定，你也可以现在先选。</p>}
      <DeliveryFlowFields value={value} onChange={setDraft} workspaces={workspaces} disabled={disabled || submit.pending || !!view.error} presets />
      <p className="delivery-flow-note">改了只管以后派的单，已派出去的照它自己抄的走。</p>
      <div className="delivery-flow-actions"><Button variant="ghost" disabled={submit.pending} onClick={reset}>取消改动</Button><Button variant="primary" disabled={disabled || !!view.error || !flowComplete(value)} busy={submit.pending} onClick={save}>保存默认</Button></div>
      {submit.error && <ErrorState>{submit.error}</ErrorState>}
      <section className="delivery-flow-projects"><div className="delivery-flow-heading"><h3>单独存过的项目</h3><Button variant="ghost" size="compact" disabled={disabled || !data.default || !projects || !!view.error || submit.pending} onClick={() => setTarget({})}>给项目单独存一套</Button></div>
        <p className="delivery-flow-note">没单独存的项目都跟上面这套走。</p>{projectsError && <ErrorState>项目列表没能读到。{projectsError}</ErrorState>}
        {Object.entries(data.projects).map(([id, flow]) => <article className="delivery-flow-project" key={id}><div><h4>{projects?.find(row => row.id === id)?.name || id}</h4><DeliveryFlowLine flow={flow} workspaces={workspaces} /></div><div className="delivery-flow-actions"><Button variant="ghost" size="compact" disabled={disabled || !!view.error || submit.pending} onClick={() => setTarget({ project: id })}>改</Button><Button variant="ghost" size="compact" disabled={disabled || !!view.error || submit.pending} onClick={() => setTarget({ project: id, restore: true })}>恢复跟默认</Button></div></article>)}
        {!Object.keys(data.projects).length && <EmptyState>还没单独存过项目。先定默认，再给需要不同流程的项目单独存。</EmptyState>}
      </section>
      {target && <DeliveryFlowProjectDialog target={target} data={data} projects={projects || []} workspaces={workspaces} disabled={disabled || !!view.error} onSave={body => owner.current.save(body)} onClose={() => setTarget(null)} />}
    </>}
  </section>;
}
