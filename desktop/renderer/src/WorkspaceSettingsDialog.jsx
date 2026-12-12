import React, { useEffect, useRef, useState } from 'react';
import { EmptyState, ErrorState } from './StatusMessage.jsx';
import Dialog from './Dialog.jsx';
import ConfirmDialog from './ConfirmDialog.jsx';
import Field from './Field.jsx';
import Button from './Button.jsx';
import MobileIconButton from './MobileIconButton.jsx';
import Icon from './Icon.jsx';
import Switch from './Switch.jsx';
import WindowEnvSettings from './WindowEnvSettings.jsx';
import WorkspaceSideLimit from './WorkspaceSideLimit.jsx';
import WorkspaceConversationRelay from './WorkspaceConversationRelay.jsx';
import WorkspaceFallback from './WorkspaceFallback.jsx';
import WorkspaceDocs from './WorkspaceDocs.jsx';
import WorkspaceHooks from './WorkspaceHooks.jsx';
import WorkspaceMcpTab from './WorkspaceMcpTab.jsx';
import { EditableAvatar } from './EditableIdentity.jsx';
import { profileError } from './profileActions.js';
import deviceAccess from './linkedDeviceAccess.mjs';
import './settings-page.css';
import { holdComposingEnter } from './imeComposition.js';
import { useSubmit } from './useSubmit.js';
import SettingsTabs from './SettingsTabs.jsx';
import { tabPanel } from './TabList.jsx';

const SECTION_TABS = { 'conversation-relay': 'side' };

const archiveErrors = {
  workspace_busy: '还有窗口正在工作，等它们空下来再归档。',
  workspace_queued: '还有副窗在排队或正在打开，稍后再归档。',
  main_agent_workspace: '这是主 agent 的工作区，请先在全局设置里更换主 agent。',
  last_workspace: '至少要保留一个工作区，不能归档最后一个。',
  window_not_local: '这个工作区有不在这台电脑的窗口，现在不能归档。',
  archive_write_failed: '归档文件没有写成功，工作区仍在列表里，请稍后重试。',
  session_save_failed: '窗口的会话记录没有保存成功，工作区没有归档，请稍后重试。',
};

const companionSaveError = failure => failure?.status >= 400 && failure.status < 500 && failure.message && !/^HTTP \d+$/.test(failure.message)
  ? failure.message
  : '没保存成功，设置保持原样；请检查连接后再试。';

function CompanionSwitch({ workspace, onSave, disabled, onSavingChange }) {
  const { pending, error, run } = useSubmit({ errorText: companionSaveError });
  const enabled = workspace.companion === true;
  const lockedOff = Boolean(workspace.lockedMouse) && !enabled;
  const toggle = async () => {
    if (disabled || pending || lockedOff || !onSavingChange(true)) return;
    try { await run(() => onSave({ companion: !enabled })); }
    finally { onSavingChange(false); }
  };
  return <section className="workspace-companion-switch" aria-labelledby="workspace-companion-title" aria-busy={pending}>
    <div className="workspace-companion-row">
      <div>
        <strong id="workspace-companion-title">陪伴</strong>
        <p className="settings-note" id="workspace-companion-help">开着时可以开几扇主窗，你跟哪扇说话哪扇醒着，其余休眠。</p>
        {lockedOff && <p className="settings-note" id="workspace-companion-locked">这个工作区锁定了一只鼠，不能开陪伴。</p>}
      </div>
      <Switch id="workspace-companion-switch" aria-labelledby="workspace-companion-title" aria-describedby={lockedOff ? 'workspace-companion-help workspace-companion-locked' : 'workspace-companion-help'} aria-checked={enabled} disabled={disabled || pending || lockedOff} onClick={toggle} />
    </div>
    {error && <ErrorState>{error}</ErrorState>}
  </section>;
}

export default function WorkspaceSettingsDialog({ workspace, windowNames, sideDirectory, avatar, client, devices, deviceClient, overrideWindows, windowId, sideWindowWorkspaces, refreshSideWindows, onSave, onSaveAvatar, hasNonLocalWindows, onArchive, onClose, disabled, backLabel, environmentNote, docsNotice, docsKey = 0, otherDevices, removedFrom = '侧栏', leaveRef, tabOrientation, onOpenFile, openSection, mcp }) {
  const access = deviceAccess[client?.device?.()?.kind];
  const initial = useRef({ displayName: workspace.displayName || workspace.id, mouseName: workspace.mouseName || '' });
  const [displayName, setDisplayName] = useState(initial.current.displayName);
  const [mouseName, setMouseName] = useState(initial.current.mouseName);
  const [confirming, setConfirming] = useState(false), [busy, setBusy] = useState(null);
  const owner = useRef(null), pendingDocs = useRef(0), closeControl = useRef(null);
  const { error, setError, run } = useSubmit({ errorText: failure => {
    if (owner.current === 'avatar') return null;
    if (owner.current === 'archive') return archiveErrors[failure.code] || profileError(failure);
    return owner.current === 'export' ? failure.message : profileError(failure);
  } });
  const [discard, setDiscard] = useState(null), [exportStatus, setExportStatus] = useState('');
  const [section, setSection] = useState(SECTION_TABS[openSection] || 'basic');
  const showFallback = access?.fallback.allowed !== false, showEnvironment = access?.environment.allowed !== false, showHooks = access?.hooks.allowed !== false, showMcp = !!mcp && access?.mcp.allowed !== false;
  const sections = [['basic', '基本信息'], ['side', '副窗设置'], ...(showFallback || showEnvironment ? [['model', '模型和环境']] : []), ['prompt', '系统提示词'], ...(showHooks ? [['hooks', 'Hook']] : []), ...(showMcp ? [['mcp', 'MCP']] : []), ['data', '数据管理']];
  const panel = id => tabPanel('workspace-settings', id, section);
  useEffect(() => () => { owner.current = null; }, []);
  const acquire = kind => {
    if (owner.current || disabled) return false;
    owner.current = kind; setBusy(kind); return true;
  };
  const release = kind => {
    if (owner.current === kind) { owner.current = null; setBusy(null); }
    return true;
  };
  const sectionSaving = (kind, active) => {
    if (!active) return release(kind);
    if (confirming || !acquire(kind)) return false;
    setError(null); return true;
  };
  const submit = async (kind, action, onSuccess) => {
    if (!acquire(kind)) return { skipped: true };
    try { return await run(action, { onSuccess }); }
    finally { release(kind); }
  };
  const leave = action => {
    if (owner.current) return;
    if (pendingDocs.current) setDiscard({ action, count: pendingDocs.current });
    else return action();
  };
  const close = () => leave(onClose);
  const openFileOutside = onOpenFile && (file => leave(() => { onClose(); onOpenFile(file); }));
  useEffect(() => {
    if (!leaveRef) return;
    leaveRef.current = close;
    return () => { leaveRef.current = null; };
  });
  const save = () => {
    if (owner.current || disabled) return;
    const input = {};
    if (displayName.trim() !== initial.current.displayName.trim()) input.displayName = displayName.trim();
    if (mouseName.trim() !== initial.current.mouseName.trim()) input.mouseName = mouseName.trim();
    if (Object.values(input).some(value => !value)) { setError('工作区名字和鼠名都要填写。'); return; }
    if (!Object.keys(input).length) { onClose(); return; }
    return submit('name', () => onSave(input), onClose);
  };
  const saveAvatar = async blob => {
    const result = await submit('avatar', () => onSaveAvatar(blob));
    if (result.skipped) throw new Error('正在保存，请稍后再试。');
    if (!result.ok) throw result.error;
  };
  const archive = () => submit('archive', onArchive, onClose);
  const exportOriginals = () => !confirming && submit('export', async () => {
    setExportStatus('');
    try { return await client.bridge.exportConversation({ kind: 'workspace', workspaceId: workspace.id }); }
    catch { throw new Error('导出原话没有完成，请检查连接后重试。'); }
  }, result => {
    if (!result.ok) setError(result.error.message);
    else if (!result.canceled) setExportStatus(`已导出 ${result.count} 条原话。`);
  });
  return <><Dialog className="workspace-settings-dialog settings-tabs-dialog" title={backLabel ? <>工作区设置<small>{workspace.displayName || workspace.id}</small></> : '工作区设置'} titleId="workspace-settings-title" closeLabel={backLabel ? undefined : '关闭工作区设置'} closeDisabled={!!busy} closeButtonRef={closeControl} initialFocusRef={closeControl} onCloseRequest={close} onSubmit={event => { event.preventDefault(); return leave(save); }}>
    {backLabel && <div className="workspace-settings-back"><MobileIconButton ref={closeControl} label={backLabel} disabled={!!busy} onClick={close}><Icon name="back" size={18} /></MobileIconButton></div>}
    <SettingsTabs idPrefix="workspace-settings" label="工作区设置分类" sections={sections} current={section} onSelect={setSection} orientation={tabOrientation}>
    <section {...panel('basic')}>
    <div className="settings-avatar-row"><EditableAvatar src={avatar} name={workspace.mouseName || workspace.displayName} onSave={saveAvatar} disabled={disabled || !!busy || !workspace.windows.length || !onSaveAvatar} /><div><p>工作区头像</p><p className="settings-note">{!workspace.windows.length ? '先新建一个窗口，再设置头像' : !onSaveAvatar ? '这个工作区的窗口不在这台电脑上，头像改不了' : '头像单独保存，本机主窗和副窗一起使用。'}</p>{onSaveAvatar && hasNonLocalWindows && <p className="settings-note">不在这台电脑上的窗口不跟着换</p>}</div></div>
    <Field id="workspace-settings-name" label="工作区名字" value={displayName} maxLength={120} disabled={disabled || !!busy} onChange={event => setDisplayName(event.target.value)} onKeyDown={holdComposingEnter} />
    <Field id="workspace-settings-mouse" label="鼠名" value={mouseName} maxLength={64} disabled={disabled || !!busy} onChange={event => setMouseName(event.target.value)} onKeyDown={holdComposingEnter} />
    <CompanionSwitch workspace={workspace} onSave={onSave} disabled={disabled || !!busy || confirming} onSavingChange={active => sectionSaving('companion', active)} />
    {otherDevices?.({ disabled: disabled || !!busy || confirming, onSavingChange: active => sectionSaving('cross-device-relay', active) })}
    <div className="settings-tab-actions"><Button disabled={!!busy} onClick={close}>取消</Button><Button variant="primary" type="submit" busy={busy === 'name'} disabled={disabled || !!busy}>保存名字</Button></div>
    </section>
    <section {...panel('side')}>
    <WorkspaceSideLimit workspace={workspace} client={client} sideWindowWorkspaces={sideWindowWorkspaces} refreshSideWindows={refreshSideWindows} disabled={disabled || !!busy || confirming} onSavingChange={active => sectionSaving('side-limit', active)} />
    {workspace.conversationRelay && <WorkspaceConversationRelay workspace={workspace} onSave={onSave} disabled={disabled || !!busy || confirming} onSavingChange={active => sectionSaving('conversation-relay', active)} />}
    </section>
    {(showFallback || showEnvironment) && <section {...panel('model')}>
    {showFallback && <WorkspaceFallback workspace={workspace} windowNames={windowNames} sideDirectory={sideDirectory} client={client} disabled={disabled || !!busy || confirming} onSavingChange={active => sectionSaving('fallback', active)} />}
    {showEnvironment && <div onKeyDown={event => { if (event.key === 'Enter' && event.target.tagName === 'INPUT') event.preventDefault(); }}>
      {windowId && client ? <><WindowEnvSettings key={windowId} client={client} windowId={windowId} disabled={disabled || !!busy || confirming} onSavingChange={active => sectionSaving('env', active)} />{hasNonLocalWindows && <p className="settings-note">不在这台电脑上的窗口不带</p>}</> : <fieldset className="mcp-settings"><legend>环境变量</legend>{workspace.windows.length ? <p className="settings-note">这个工作区的窗口不在这台电脑上，环境变量改不了</p> : <EmptyState>先新建一个窗口，再设置环境变量</EmptyState>}</fieldset>}
    </div>}
    {environmentNote && <fieldset className="mcp-settings"><legend>环境变量</legend><p className="settings-note">{environmentNote}</p></fieldset>}
    </section>}
    <section {...panel('prompt')}>
    {docsNotice}
    <WorkspaceDocs key={docsKey} client={client} workspaceId={workspace.id} devices={devices} deviceClient={deviceClient} overrideWindows={overrideWindows} disabled={disabled || !!busy || confirming || !!discard} onSavingChange={active => sectionSaving('docs', active)} onPendingChange={count => { pendingDocs.current = count; }} onSaved={() => {}} onCancel={onClose} cancelLabel="取消，回会话" />
    </section>
    {showHooks && <section {...panel('hooks')}>
    {section === 'hooks' && <WorkspaceHooks client={client} workspaceId={workspace.id} deviceId={client.deviceId} onOpenFile={openFileOutside} />}
    </section>}
    {showMcp && <section {...panel('mcp')}>
    {section === 'mcp' && <WorkspaceMcpTab client={client} workspace={workspace} workspaces={mcp.workspaces} disabled={disabled || !!busy || confirming} onOpenGlobalSettings={() => leave(() => { onClose(); mcp.onOpenGlobalSettings(); })} />}
    </section>}
    <section {...panel('data')}>
    {client?.bridge?.exportConversation && <div><Button disabled={disabled || !!busy || confirming} busy={busy === 'export'} onClick={exportOriginals}>导出原话</Button>{exportStatus && <p className="settings-note" role="status">{exportStatus}</p>}</div>}
    <div className="settings-archive-action"><Button variant="danger" disabled={disabled || !!busy} onClick={() => leave(() => { setError(''); setConfirming(true); })}>归档工作区</Button><p className="settings-note">文件夹和聊天记录会保留，可在全局设置里恢复。</p></div>
    </section>
    {!confirming && error && <ErrorState>{error}</ErrorState>}
    </SettingsTabs>
  </Dialog>{confirming && <ConfirmDialog title="归档工作区" titleId="workspace-archive-title" confirmLabel={busy === 'archive' ? '正在归档…' : '确认归档工作区'} confirmDisabled={disabled || !!busy} cancelDisabled={!!busy} onConfirm={archive} onCloseRequest={() => { if (!owner.current) { setConfirming(false); setError(''); } }}>
    <p>归档「{workspace.displayName || workspace.id}」后，它和里面的窗口会从{removedFrom}移走。工作区文件夹、会话和聊天记录不删除，可在全局设置的「已归档的工作区」里恢复。</p>
    {error && <ErrorState>{error}</ErrorState>}
  </ConfirmDialog>}{discard && <ConfirmDialog title="放弃未保存的说明书？" titleId="workspace-doc-discard-title" confirmLabel="放弃并继续" confirmDisabled={disabled || !!busy} onConfirm={() => { const action = discard.action; setDiscard(null); action(); }} onCloseRequest={() => setDiscard(null)}><p>说明书有 {discard.count} 块还没保存，放弃吗</p></ConfirmDialog>}</>;
}
