import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import Icon from './Icon.jsx';
import { ErrorState, LoadingState } from './StatusMessage.jsx';
import { FolderOpenIcon } from '@phosphor-icons/react/dist/csr/FolderOpen';
import { CircleNotchIcon } from '@phosphor-icons/react/dist/csr/CircleNotch';
import { effortLevels, providerRunner, providerUsesPoints } from '../../../kit/launch-options.mjs';
import LoginFlow from './LoginFlow.js';
import LoginDevices from './LoginDevices.jsx';
import LoginConnectionChoices from './LoginConnectionChoices.jsx';
import LoginProviderChoices from './LoginProviderChoices.jsx';
import LoginApiSettings from './LoginApiSettings.jsx';
import { loginCopy, loginCarryOptions, terminalLoginText, terminalLoginCommand, providerInstallText, pointsText } from './login-text.js';
import canChooseLoginCarry, { loginCarriesByRelay } from './canChooseLoginCarry.js';
import { handoffModes } from './handoffModes.js';
import LoginClaudeAccounts from './LoginClaudeAccounts.jsx';
import { loginReady } from './loginTransport.js';
import LoginPrompt from './LoginPrompt.jsx';
import LoginNotification from './LoginNotification.jsx';
import SegmentedControl from './SegmentedControl.jsx';
import Field from './Field.jsx';
import Button from './Button.jsx';
import Dialog from './Dialog.jsx';
import IconButton from './IconButton.jsx';
import WakeFiles from './WakeFiles.jsx';
import HandoffModeSelector from './HandoffModeSelector.jsx';
import ProjectCreateDialog from './board/ProjectCreateDialog.jsx';
import useClaudeHookNotice from './useClaudeHookNotice.js';
import LoginHookNotice from './LoginHookNotice.jsx';
import LoginHookMoveDialog from './LoginHookMoveDialog.jsx';
import { isComposing } from './imeComposition.js';
import Tooltip from './Tooltip.jsx';

const examples = { claude: 'claude-sonnet-4-6[1m]', 'openai-codex': 'gpt-6-astra', openai: 'gpt-6-astra', 'kimi-coding': 'k3' };
// The minimal desktop menu does not register the native Select All accelerator.
export function selectLoginInput(event) {
  if ((event.metaKey || event.ctrlKey) && !event.altKey && !isComposing(event)
    && event.key.toLowerCase() === 'a' && event.target.tagName === 'INPUT') {
    event.preventDefault();
    event.target.select();
  }
}

export default function LoginDialog({ flow: suppliedFlow, client = suppliedFlow?.client, devices = [client.device()], deviceClient = () => client, skipDevice = false, reloginWindowId = '', onSelectDevice, onRemoved = () => {}, onWarning = () => {}, workspaces, sides, windows = {}, selectedWorkspaceId, selectedWindowId, onClose, onCompleted, onResumeSideWindow, onOpenTerminal, onOpenFile }) {
  const [pickDevice, setPickDevice] = useState(() => !skipDevice && devices.filter(loginReady).length > 1);
  const [selectedDevice, setSelectedDevice] = useState('');
  const [terminalLogin, setTerminalLogin] = useState(false);
  const eligibleDevice = devices.find(device => device.id === selectedDevice && loginReady(device));
  const [flow] = useState(() => suppliedFlow || new LoginFlow({
    workspaces, sides, windows, workspaceId: selectedWorkspaceId, windowId: selectedWindowId, reloginWindowId, client, onCompleted, onClosed: onClose,
    onDisconnected: () => setPickDevice(true), onRemoved, onWarning, onResumeSideWindow,
  }));
  useEffect(() => { flow.setWindows(windows); }, [flow, windows]);
  const state = useSyncExternalStore(flow.subscribe, flow.snapshot, flow.snapshot);
  const closeButton = useRef(null);
  const hooks = useClaudeHookNotice(client, state, !flow.reloginWindowId && !pickDevice);
  useEffect(() => { flow.setWorkspaces(workspaces, sides); }, [flow, workspaces, sides]);
  useEffect(() => {
    flow.connect();
    return () => flow.dispose();
  }, [flow]);
  const close = async () => {
    if (!await flow.cancel(true)) return false;
    onClose(); return true;
  };
  const openFileOutside = onOpenFile && (async file => { if (await close()) onOpenFile(file); });
  const openLink = url => flow.openLink(url);
  const selectDevice = id => {
    if (id !== client.deviceId) { onSelectDevice(id); return; }
    setSelectedDevice(''); setPickDevice(false); flow.update({ error: '', disconnected: false });
    if (flow.reloginWindowId) void flow.startRelogin(); else void flow.loadProviders();
  };
  const relogin = !!flow.reloginWindowId;
  const provider = flow.provider();
  const points = providerUsesPoints(state.provider);
  const lockedMouse = flow.lockedMouse();
  const directCreate = !pickDevice && flow.lockedCreate();
  const brainSwap = !!lockedMouse && !directCreate;
  const lockedWindowId = flow.lockedWindowId();
  const showCarryChoice = !pickDevice && !relogin && !directCreate && state.step === 3 && canChooseLoginCarry(state);
  const apiStep = state.step === 2 && state.connectionMethod === 'api';
  const primaryLabel = showCarryChoice && state.busy ? '正在更换…' : directCreate ? `创建${lockedMouse}` : state.step === 3 ? brainSwap || state.windowId ? '更换模型' : '新建窗口' : '继续';
  const opening = flow.opening;
  const defaultModel = flow.defaultModel();
  const projectName = id => state.openingProjects.find(project => project.id === id)?.name || id || loginCopy.noProject;
  const visibleThreads = state.openingOptions?.threads.filter(thread => `thread:${thread.name}` === state.topicChoice || `${thread.name} ${projectName(thread.project)}`.toLocaleLowerCase().includes(state.topicFilter.toLocaleLowerCase())) || [];
  const apiReason = client.device()?.capabilities?.includes('login-custom-providers') ? loginCopy.noPi : '这台后台太旧';
  const title = pickDevice ? loginCopy.deviceTitle : relogin ? '重新登录 Claude' : directCreate ? `创建${lockedMouse}` : brainSwap && state.step === 0 ? `给${lockedMouse}更换模型` : [state.windowId ? '选择工作区和窗口' : '选择工作区', '选怎么连', '连接设置', '窗口设置'][state.step];
  const deviceName = client.device()?.name || (client.device()?.kind === 'local' ? '这台电脑' : client.deviceId);
  if (terminalLogin) return <div className="login-terminal-return"><span>{terminalLoginText(state.provider, deviceName).returned}</span><Button variant="ghost" onClick={() => setTerminalLogin(false)}>回到登录</Button></div>;
  return <><Dialog onKeyDown={selectLoginInput} className="login-shell" title={<><Icon name="login" size={15} />{directCreate ? '开新窗口' : relogin ? '重新登录' : '登录'}</>} titleId="login-shell-title" closeLabel={directCreate ? '关闭开窗' : '关闭登录'} closeDisabled={state.cancelling && !state.disconnected} onCloseRequest={close} closeButtonRef={closeButton} initialFocusRef={closeButton}
    actions={pickDevice ? <Button variant="primary" disabled={!eligibleDevice} onClick={() => { if (eligibleDevice) selectDevice(eligibleDevice.id); }}>继续</Button> : <>{state.busy ? <Button disabled={state.cancelling} onClick={() => flow.cancel()}>取消</Button> : !relogin && state.step > 0 ? <Button onClick={() => flow.back()}><Icon name="back" size={12} />返回</Button> : null}{relogin ? !state.busy && <Button variant="primary" disabled={state.disconnected || !state.windowId} onClick={() => flow.startRelogin()}>重新登录</Button> : state.step === 0 && opening.active() ? <Button className="login-opening-next" variant="primary" busy={state.resuming} disabled={!flow.canNext()} onClick={() => flow.next()}>{opening.existing() ? loginCopy.goToWindow : '继续'}</Button> : !apiStep && !hooks.warn ? <Button variant="primary" disabled={!flow.canNext() || hooks.checking} onClick={() => flow.next()}>{primaryLabel}</Button> : null}</>}>
    <p className="login-preview-note">{relogin ? '只恢复这个窗口的 Claude 登录，窗口和会话都保留。' : directCreate ? '工作区已保存开窗配置。' : brainSwap ? '工作区人格不变，只更换模型。' : '选择工作区，再决定用账号还是 API 连接。'}</p>
    {!relogin && !directCreate && !pickDevice && <ol className="login-steps">{['工作区', '怎么连接', '连接设置', '窗口设置'].map((name, i) => <li key={name} aria-current={i === state.step ? 'step' : undefined} className={i < state.step ? 'passed' : undefined}><span>{i + 1}</span>{name}</li>)}</ol>}
    <div className="login-body"><h2 id="login-title">{title}</h2>
      {state.error && <ErrorState>{state.error}</ErrorState>}
      {pickDevice ? <LoginDevices devices={devices} deviceClient={deviceClient} selected={selectedDevice} onChoose={setSelectedDevice} /> : relogin ? <section className="login-relogin">
        <p className="login-description">正在恢复 {state.windows[flow.reloginWindowId]?.displayName || flow.reloginWindowId} 的 Claude 登录。</p>
        {state.disconnected && state.busy && <p role="status">{state.cancelling ? loginCopy.cancelPending : loginCopy.disconnected}</p>}
        {state.linkError && <ErrorState>{state.linkError}</ErrorState>}
        <LoginNotification key={JSON.stringify(state.notification)} notification={state.notification} openLink={openLink} />
        <LoginNotification notification={state.notice} openLink={openLink} />
        {state.prompt && <LoginPrompt key={state.prompt.id} prompt={state.prompt} onRespond={(id, value) => flow.respond(id, value)} disabled={state.cancelling || state.disconnected} />}
        {state.busy && <p className="login-auth-status" role="status">{state.cancelling ? loginCopy.cancelling : state.starting ? loginCopy.starting : '正在等待授权…'}</p>}
      </section> : <>
      {state.disconnected && state.busy && <p role="status">{state.cancelling ? loginCopy.cancelPending : loginCopy.disconnected}</p>}
      {state.linkError && <ErrorState>{state.linkError}</ErrorState>}
      {state.conflictId && <Button disabled={state.cancelling || !loginReady(client.device())} onClick={() => flow.cancelConflict()}>{loginCopy.cancelOther}</Button>}
      {state.installUrl && <a href={state.installUrl} onClick={event => { event.preventDefault(); openLink(state.installUrl); }}>安装说明</a>}
      {state.step === 0 && <><div className="login-options login-scroll-options">{state.workspaces.map(workspace => <Button variant="card" className="login-option" key={workspace.id} aria-pressed={state.workspaceId === workspace.id} onClick={() => flow.chooseWorkspace(workspace.id)}><span>{workspace.displayName || workspace.id}</span></Button>)}{!state.workspaces.length && <LoadingState>正在读取工作区…</LoadingState>}</div>
        {flow.workspace() && lockedMouse && <section><h3 className="login-description">{directCreate ? '工作区人格' : '更换模型'}</h3><p className="login-description">{directCreate ? `这个工作区的人格是${lockedMouse}，会按工作区保存的配置直接创建。` : `${lockedMouse}的名字、工作文件夹、开窗记忆和洗脸规则保留，只更换连接方式、服务商和型号。`}</p>{brainSwap && state.windows[lockedWindowId]?.launchReady === false && <LoadingState>正在读取窗口设置…</LoadingState>}{state.busy && <p role="status">正在{directCreate ? '创建' : '更换'}{lockedMouse}…</p>}</section>}
        {flow.workspace() && !lockedMouse && <section>
          {!state.windowId && <div className="login-opening">
            {state.openingStatus === 'legacy' ? <p className="login-opening-note" role="note">{loginCopy.openingLegacy}</p> : state.openingStatus === 'ready' ? <>
              <SegmentedControl aria-label={loginCopy.windowKind}>
                {['main', 'side'].map(kind => <Button key={kind} aria-pressed={state.windowKind === kind} disabled={state.resuming || !state.openingOptions.canOpen[kind].ok} onClick={() => opening.set('windowKind', kind)}>{kind === 'main' ? loginCopy.mainWindow : loginCopy.sideWindow}</Button>)}
              </SegmentedControl>
              {opening.isSide() && <>
                <SegmentedControl aria-label={loginCopy.topicMode}>
                  <Button aria-pressed={state.topicMode === 'new'} disabled={state.resuming} onClick={() => opening.set('topicMode', 'new')}>{loginCopy.topicNew}</Button>
                  <Button aria-pressed={state.topicMode === 'existing'} disabled={state.resuming || !state.openingOptions.threads.length} onClick={() => opening.set('topicMode', 'existing')}>{loginCopy.topicExisting}</Button>
                </SegmentedControl>
                {state.topicMode === 'existing' && <>
                  <Field id="login-topic-filter" aria-label={loginCopy.topicFilter} placeholder={loginCopy.topicFilter} value={state.topicFilter} disabled={state.resuming} onChange={event => opening.set('topicFilter', event.target.value)} />
                  <Field as="select" id="login-topic-choice" label={loginCopy.topicLabel} value={state.topicChoice} disabled={state.resuming} onChange={event => opening.set('topicChoice', event.target.value)}>
                    <option value="">{loginCopy.topicChoose}</option>
                    {visibleThreads.map(thread => <option key={thread.name} value={`thread:${thread.name}`}>{projectName(thread.project)} · {thread.name}</option>)}
                  </Field>
                </>}
                {state.topicMode === 'new' && <>
                  <Field id="login-new-topic" label={loginCopy.topicNew} value={state.topic} disabled={state.resuming} onChange={event => opening.set('topic', event.target.value)} />
                  <Field as="select" id="login-topic-project" label={loginCopy.projectLabel} hint={loginCopy.projectOptional} value={state.topicProject} disabled={state.resuming} onChange={event => opening.chooseProject(event.target.value)}>
                    <option value="">{loginCopy.projectChoose}</option>{state.openingProjects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
                    {state.openingProjectWritable && <option value="new-project">{loginCopy.projectCreate}</option>}
                  </Field>
                  {state.topicProject && state.topicProject === state.openingOptions.recentProject && <p className="login-opening-note">{loginCopy.recentProject}</p>}
                </>}
                {opening.existing() && <p className="login-opening-note" role="status">{loginCopy.existingSide}</p>}
              </>}
            </> : state.openingStatus === 'failed' ? <Button onClick={() => opening.retry()}>{loginCopy.openingRetry}</Button> : null}
            {opening.problem() && <p className="login-opening-note" role="status">{opening.problem()}</p>}
          </div>}
          {!state.windowId ? !opening.isSide() && <Field id="login-window-name" label="窗口名字" hint="不填时使用工作区名字。" aria-label="新窗口名字" value={state.displayName} placeholder={flow.workspace().displayName || flow.workspace().id} onChange={event => flow.setDisplayName(event.target.value)} /> : <p className="login-description" role="note">给 {state.windows[state.windowId]?.displayName || state.windowId} 更换模型。更换运行器会清掉当前会话；工作区和以前保存的会话保留。</p>}
          {state.windowId && state.windows[state.windowId]?.launchReady === false && <LoadingState>正在读取窗口设置…</LoadingState>}
        </section>}</>}
      {state.step === 1 && <>{!state.windowId && !lockedMouse && <><Field as="select" id="login-workspace-model" label="模型" value={state.workspaceModel ? 'workspace' : 'choose'} onChange={event => flow.chooseDefaultModel(event.target.value === 'workspace')}><option value="workspace" disabled={!!defaultModel.reason}>{defaultModel.label || '用工作区默认模型'}</option><option value="choose">自己选模型</option></Field>{defaultModel.reason && <p className="login-description">{defaultModel.reason}</p>}</>}{state.workspaceModel ? defaultModel.metered && <p role="note">{defaultModel.points ? pointsText(defaultModel.brain.provider).defaultModel : '这个默认模型使用 API，按量付费。'}<Button disabled={state.allowWorkspaceApi} onClick={() => flow.update({ allowWorkspaceApi: true })}>{defaultModel.points ? state.allowWorkspaceApi ? '已允许这次建窗扣点数' : '允许这次建窗扣点数' : state.allowWorkspaceApi ? '已允许这次建窗用 API' : '允许这次建窗用 API'}</Button></p> : <LoginConnectionChoices method={state.connectionMethod} apiEnabled={flow.apiAvailable()} apiReason={apiReason} onChoose={method => flow.chooseConnection(method)} />}</>}
      {state.step === 2 && state.connectionMethod === 'account' && <><LoginProviderChoices method="account" providers={state.providers} selected={state.provider} onAccount={id => flow.chooseAccountProvider(id)} /><LoginClaudeAccounts provider={provider} selected={state.claudeAccountId} disabled={state.busy} onChoose={id => flow.chooseClaudeAccount(id)} inherit={state.claudeInherit} onInherit={value => flow.update({ claudeInherit: value })} />{provider?.installed === false && <p>{providerInstallText(state.provider)} <a href={provider.installUrl} onClick={event => { event.preventDefault(); openLink(provider.installUrl); }}>安装说明</a></p>}{providerRunner(state.provider) === 'acp' && <section className="login-terminal-auth"><p>{terminalLoginText(state.provider, deviceName).intro}</p>{provider?.command && onOpenTerminal && !provider.loggedIn && <Button onClick={() => { try { onOpenTerminal(terminalLoginCommand(provider)); setTerminalLogin(true); } catch (error) { flow.update({ error: error.message || '终端没能打开，请重试。' }); } }}>{terminalLoginText(state.provider, deviceName).button}</Button>}<Button variant="ghost" disabled={state.loading} onClick={() => flow.loadProviders(true)}>重新读取登录状态</Button><p>登好后回来重新读取，再继续。</p></section>}</>}
      {apiStep && <><p className="login-device-note">存在：{deviceName}</p>{state.apiView === 'providers' ? <LoginProviderChoices method="api" providers={state.providers} onPreset={(id, kind) => flow.api.openProvider(id, kind)} onCustom={() => flow.api.openCustom()} onRelay={() => flow.api.openCustom('relay')} onDirect={id => flow.api.direct(id)} onEdit={id => flow.api.openProvider(id, 'edit')} /> : <LoginApiSettings draft={state.apiDraft} models={state.apiModels} errors={state.apiErrors} probeError={state.apiProbeError} probing={state.apiProbing} saving={state.apiSaving} busy={state.busy} disconnected={state.disconnected || state.cancelling} prompt={state.prompt} notice={state.notice} onSet={(field, value) => flow.api.set(field, value)} onProbe={key => flow.api.probe(key)} onSave={key => flow.api.save(key)} onRespond={(id, value) => flow.respond(id, value)} />}</>}
      {state.step === 3 && <>
        {state.connectionMethod === 'api' && <p className="login-selection-summary"><span>连接</span><span>{provider?.name} · {provider?.api === 'anthropic-messages' ? 'Claude 格式' : 'OpenAI 格式'} · {state.model}</span></p>}
        <div className="login-launch">
          {!state.workspaceModel && state.connectionMethod !== 'api' && state.provider !== 'claude' && state.models.length > 0 && <Field as="select" id="login-model" label="选择模型" aria-label="选择模型" disabled={!!state.modelOverride.trim()} value={state.model} onChange={event => flow.chooseModel(event.target.value)}><option value="">默认模型（清除选择）</option>{state.models.map(model => <option value={model.id} key={model.id}>{model.name} · {model.id}</option>)}</Field>}
          {state.workspaceModel && <p>{defaultModel.label || defaultModel.reason}</p>}
          {!points && !state.workspaceModel && state.connectionMethod !== 'api' && <Field id="login-model-override" label={state.provider === 'claude' ? '模型' : '手填模型'} hint={state.provider === 'claude' ? '可填写模型标识，支持 [1m]；留空使用默认模型。' : state.model ? '清除上方选择后可手填模型。' : '选择或手填任选一种；都不填时使用默认模型。'} disabled={!!state.model} value={state.modelOverride} placeholder={examples[state.provider]} onChange={event => flow.setLaunch('modelOverride', event.target.value)} />}
          {!brainSwap && <div className="ui-field"><label htmlFor="login-work-directory">工作目录</label><div className="login-directory"><Field id="login-work-directory" aria-describedby="login-work-directory-hint" value={state.workDir} placeholder={flow.workspace()?.workDir || '工作区默认目录'} onChange={event => flow.setLaunch('workDir', event.target.value)} />{client.device()?.kind === 'local' && client.bridge?.pickLoginDirectory && <Tooltip text="选择文件夹"><IconButton aria-label="选择工作文件夹" disabled={state.pickingDirectory} onClick={() => flow.pickDirectory()}><FolderOpenIcon size={18} weight="light" aria-hidden="true" /></IconButton></Tooltip>}</div><p id="login-work-directory-hint" className="ui-field-hint">{client.device()?.kind !== 'local' && loginCopy.remoteDirectory} 留空使用工作区目录。{state.windowId && ' 更换目录会开启新会话，已保存的对话会保留。'}</p></div>}
          <div className="login-launch-row">{!brainSwap && <Field as="select" id="login-permissions" label="权限模式" value={state.permissions} onChange={event => flow.setLaunch('permissions', event.target.value)}><option value="ask">操作前询问</option><option value="never">跳过审批</option></Field>}{!points && <Field as="select" id="login-effort" label="推理档位" disabled={state.workspaceModel} value={state.effort} onChange={event => flow.setLaunch('effort', event.target.value)}><option value="">服务商默认</option>{effortLevels(state.provider).map(level => <option key={level} value={level}>{level}</option>)}</Field>}</div>
          {!points && <Field id="login-extra-args" label="额外参数" hint="含空格的值请加引号；不会执行这里填写的命令。" value={state.extraArgs} placeholder="可选的命令行参数" spellCheck={false} onChange={event => flow.setLaunch('extraArgs', event.target.value)} />}
          <section className="login-command" aria-label="命令预览"><span>命令预览</span>{flow.launchError() ? <ErrorState>{flow.launchError()}</ErrorState> : <code>{flow.preview()}</code>}<small>此处展示启动选项，应用会自动补充连接和会话参数。{state.provider !== 'claude' && ' 审批由应用管理。'}</small></section>
        </div>
        {!state.windowId && !lockedMouse && !opening.isSide() && <HandoffModeSelector id="login-compact-kind" label="交接模式" options={handoffModes} value={state.compactKind} disabled={state.busy || state.disconnected} onChange={value => flow.setLaunch('compactKind', value)} />}
        {!points && !state.windowId && !lockedMouse && !opening.isSide() && <WakeFiles client={client} workspaceId={state.workspaceId} items={state.wakeItems} onChange={items => flow.setWakeItems(items)} onSkip={() => flow.setWakeItems([])} disabled={state.busy || state.disconnected} error={state.wakeError} />}
        {state.windowId && <p className="login-description">将更换 {state.windows[state.windowId]?.displayName || state.windowId} 的模型。{!showCarryChoice && !loginCarriesByRelay(state) && '更换运行器会清掉当前会话。'}</p>}
        {hooks.checking && <LoadingState>正在看这个工作区的 Hook…</LoadingState>}
        {hooks.warn && <LoginHookNotice preview={hooks.preview} brandName={hooks.brandName} targetName={provider?.name} disabled={!flow.canNext()} onMove={hooks.start} onSkip={() => flow.next()} />}
        {showCarryChoice && <HandoffModeSelector id="login-session-carry" label="这段对话怎么接" options={loginCarryOptions} value={state.carryMode} disabled={state.busy || state.disconnected} onChange={value => flow.setLaunch('carryMode', value)} />}
        {points && !state.workspaceModel && <label className="login-points-confirm"><input type="checkbox" checked={state.allowPoints} disabled={state.busy} onChange={event => flow.update({ allowPoints: event.target.checked })} />{pointsText(state.provider).consent}</label>}
        {flow.accountLoggedIn() && !state.busy && <p>已登录，继续即可连接这个窗口。</p>}
        <LoginNotification key={JSON.stringify(state.notification)} notification={state.notification} openLink={openLink} />
        <LoginNotification notification={state.notice} openLink={openLink} />
        {state.prompt && <LoginPrompt key={state.prompt.id} prompt={state.prompt} onRespond={(id, value) => flow.respond(id, value)} disabled={state.cancelling || state.disconnected} />}
        {state.busy && (showCarryChoice && !state.cancelling && state.loginPhase === 'switching'
          ? <LoadingState as="div"><span className="login-carry-wait"><CircleNotchIcon size={16} weight="light" aria-hidden="true" /><span>{state.carryMode === 'transcribe' ? loginCopy.carryTranscribeWaiting : loginCopy.carryHandoffWaiting}<small>{state.carryMode === 'transcribe' ? loginCopy.carryTranscribeWaitHint : loginCopy.carryHandoffWaitHint}</small></span></span></LoadingState>
          : <p className="login-auth-status" role="status">{state.cancelling ? loginCopy.cancelling : state.starting ? loginCopy.starting : '正在等待授权…'}</p>)}
      </>}
      {state.loading && <LoadingState>正在加载…</LoadingState>}
      </>}
    </div>
  </Dialog>{state.creatingProject && <ProjectCreateDialog key={state.workspaceId} api={flow.client.api} initial={{ name: '' }} projects={state.openingProjects} onClose={() => opening.set('creatingProject', false)} onCreated={project => opening.createdProject(project)} />}{hooks.moving && <LoginHookMoveDialog client={client} workspace={flow.workspace()} preview={hooks.preview} failed={hooks.failed} brandName={hooks.brandName} targetName={provider?.name} onOpenFile={openFileOutside} onReread={hooks.reread} onMoved={hooks.finish} onClose={hooks.stop} onContinue={() => { hooks.stop(); void flow.next(); }} />}</>;
}
