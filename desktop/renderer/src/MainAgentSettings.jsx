import React, { useEffect, useRef, useState } from 'react';
import { LoadingState, ErrorState } from './StatusMessage.jsx';
import Field from './Field.jsx';
import Button from './Button.jsx';
import { createMainAgentSettingsReader, emptyMainAgent } from './globalSettingsReads.js';
import { useSubmit } from './useSubmit.js';

export default function MainAgentSettings({ api, workspaces, agents, disabled, problemText, windowName }) {
  const [mainView, setMainView] = useState(emptyMainAgent), { pending: mainBusy, run: runMain } = useSubmit();
  const { mainAgent, mainError } = mainView;
  const mainReader = useRef(null), lastMainView = useRef(emptyMainAgent);
  const readMainAgent = () => mainReader.current?.read();
  useEffect(() => {
    const reader = createMainAgentSettingsReader(api, !disabled, lastMainView.current);
    mainReader.current = reader;
    reader.subscribe(value => { lastMainView.current = value; setMainView(value); });
    reader.read();
    const timer = setInterval(reader.read, 10000);
    return () => { reader.dispose(); mainReader.current = null; clearInterval(timer); };
  }, [api, disabled]);
  function changeMainAgent(event) {
    const reader = mainReader.current, workspace = event.target.value || null;
    if (!reader || disabled) return;
    return runMain(() => reader.save(workspace));
  }
  const selectedWorkspace = workspaces.find(item => item.id === mainAgent?.workspace);
  const problem = mainAgent?.problem ? problemText(mainAgent.problem) : '';
  return <section className="settings-section" aria-labelledby="settings-main-agent-title"><h2 id="settings-main-agent-title">主 agent</h2>
    <Field as="select" id="settings-main-agent" label="主 Agent 工作区" aria-label="主 Agent 工作区" hint="锁定工作区也能选，但不能开副窗。" value={mainAgent?.workspace || ''} disabled={disabled || mainBusy || !mainAgent} onChange={changeMainAgent}>
      <option value="">不设</option>{mainAgent?.workspace && !selectedWorkspace && <option value={mainAgent.workspace}>{mainAgent.workspace}（已不在列表里）</option>}
      {workspaces.map(workspace => <option key={workspace.id} value={workspace.id}>{workspace.displayName || workspace.id}{workspace.windows?.length === 1 ? ` · ${windowName(agents, workspace.windows[0])}` : ''}</option>)}
    </Field>
    {!mainAgent && !mainError && (disabled ? <ErrorState>连接恢复后再读取主 agent 设置。</ErrorState> : <LoadingState>正在读取主 Agent 设置…</LoadingState>)}
    {problem && <p className="settings-note">{problem}</p>}{selectedWorkspace?.lockedMouse && <p className="settings-note">锁定工作区开不了副窗。</p>}
    {mainError && <><ErrorState>{mainError}</ErrorState><Button onClick={readMainAgent} disabled={disabled || mainBusy}>重新读取</Button></>}
  </section>;
}
