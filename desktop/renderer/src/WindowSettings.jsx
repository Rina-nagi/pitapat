import React, { useEffect, useRef, useState } from 'react';
import { LoadingState, ErrorState } from './StatusMessage.jsx';
import Dialog from './Dialog.jsx';
import Button from './Button.jsx';
import Switch from './Switch.jsx';
import HandoffModeSelector from './HandoffModeSelector.jsx';
import { handoffModes } from './handoffModes.js';
import Field from './Field.jsx';
import './window-settings.css';
import { brainParts } from './brainLabel.js';
import { knownAccountName } from './accountName.js';
import { windowLimitations } from './windowLimitations.js';
import { loginReady } from './loginTransport.js';
import WakeFiles from './WakeFiles.jsx';
import { saveWakeFiles, wakeFilesError } from './wakeFiles.js';
import { createInstallationReader, createProviderLabelReader, createWakeFilesReader, emptyInstallation, emptyWakeFiles } from './windowSettingsReads.js';
import ModelSelector from './ModelSelector.jsx';
import UsageSummary from './UsageSummary.jsx';
import UsageReadout from './UsageReadout.jsx';
import deviceAccess from './linkedDeviceAccess.mjs';
import { useSubmit } from './useSubmit.js';
import SettingsTabs from './SettingsTabs.jsx';
import { tabPanel } from './TabList.jsx';

// 安装那几句字照这台电脑实际开的窗口说（Mac 开「终端」、Windows 开 PowerShell）；
// 平台和 main.jsx 判 macos 用的是同一个来源，不另开 IPC 口子。
const INSTALL_COPY = /^Win/.test(globalThis.navigator?.platform || '') ? {
  hint: '安装时会打开 PowerShell 窗口跑官方安装脚本，装到你自己用户的目录，一般不会问管理员权限；装的时候桌面别锁着。装完回到 App 再检查一次安装状态。',
  button: '打开 PowerShell 窗口安装',
  opened: '已打开 PowerShell 窗口',
  notice: '已打开 PowerShell 窗口。装完回到 App 检查安装状态。',
  failed: '未能打开 PowerShell 窗口，请重试。',
} : {
  hint: '安装时会打开终端，可能会问电脑密码；之后要在系统设置里打开「辅助功能」和「屏幕录制」。回到 App 后重新检查安装状态。',
  button: '打开终端安装',
  opened: '已打开安装终端',
  notice: '已打开安装终端。完成后回到 App 检查安装状态。',
  failed: '未能打开安装终端，请重试。',
};

const allSections = [
  ['model', '模型'], ['tools', '工具服务'], ['files', '开窗文件'], ['session', '会话'], ['wake', '自主唤醒'],
];

function useInstallationRead(client, windowId, enabled, onReadKimiCu) {
  const installation = useRef(null), request = useRef(onReadKimiCu);
  request.current = onReadKimiCu;
  const [view, setView] = useState(emptyInstallation);
  useEffect(() => {
    if (!enabled) return;
    const reader = createInstallationReader(windowId, () => request.current());
    installation.current = reader;
    reader.subscribe(setView); reader.read(); window.addEventListener('focus', reader.read);
    return () => { installation.current = null; window.removeEventListener('focus', reader.read); reader.dispose(); };
  }, [client, windowId, enabled]);
  return { ...view, readInstallation: () => installation.current?.read() };
}

function modelLine(brain, labels) {
  const parts = brainParts(brain, labels);
  return `${brain.runner === brain.provider ? '' : `${brain.runner || '—'} · `}${[parts.provider, knownAccountName(labels, brain), parts.model].filter(Boolean).join(' · ')}`;
}

function formatWashLimit(value, mode) {
  return Number.isFinite(value) ? String(mode === 'tokens' ? value / 1000 : value) : '';
}

export default function WindowSettings({ mobile = false, name, runner, transport, provider, account, capabilities, model, launchReady, client, windowId, workspaceId, isMainWindow, onChangeBrain, permissions, kimiCu, compactKind = 'work', lifetick = false, wakeMessage = null, idleShutdown, washRule = null, autoWash = null, autoWashActive, autoCompact, autoCompactAvailable = false, context = null, compactions, quota, speed, onSave, onReadKimiCu, onInstallKimiCu, onClose, disabled = false, workspaceLink }) {
  const closeButton = useRef(null), wakeFiles = useRef(null);
  const [notice, setNotice] = useState('');
  const { pending: saving, error, run } = useSubmit({ errorText: ({ current, failure, fallback }) => current?.() === false ? null : failure?.message || fallback });
  const [section, setSection] = useState('model');
  const [installInfo, setInstallInfo] = useState(false), [installOpened, setInstallOpened] = useState(false);
  const [providerLabel, setProviderLabel] = useState(null);
  const [permissionConfirmation, setPermissionConfirmation] = useState(false), [modelOpen, setModelOpen] = useState(false);
  const phoneSettings = mobile || deviceAccess[client?.device?.()?.kind]?.windowSettings.presentation === 'phone';
  const remoteDevice = !phoneSettings && client?.device()?.kind === 'ssh';
  const { installed, checking, checkError, readInstallation } = useInstallationRead(client, windowId, !phoneSettings && !remoteDevice && Boolean(onReadKimiCu), onReadKimiCu);
  const canWake = !phoneSettings && isMainWindow && transport === 'local' && capabilities?.wakeItems === true;
  const [{ wakeItems, wakeError }, setWakeView] = useState(emptyWakeFiles), [wakeNotice, setWakeNotice] = useState('');
  useEffect(() => {
    if (!canWake) return;
    const reader = createWakeFilesReader(client, windowId);
    wakeFiles.current = reader;
    reader.subscribe(setWakeView); setWakeNotice(''); reader.read();
    return () => { wakeFiles.current = null; reader.dispose(); };
  }, [canWake, client, windowId]);
  const editFiles = items => { wakeFiles.current?.edit(items); setWakeNotice(''); };
  const saveFiles = () => {
    const reader = wakeFiles.current;
    if (!reader || disabled || wakeItems === null) return;
    return run(async () => {
      reader.error(''); setWakeNotice('');
      try { await saveWakeFiles(client, windowId, wakeItems); return true; }
      catch (failure) { reader.error(wakeFilesError(failure)); return false; }
    }, { onSuccess: saved => { if (saved && wakeFiles.current === reader) setWakeNotice('改好了。下一个新会话起带上；这一段对话里不补发。'); } });
  };
  useEffect(() => {
    if (phoneSettings || transport !== 'local' || !provider || !client || !loginReady(client.device())) return;
    const reader = createProviderLabelReader(client, provider);
    reader.subscribe(label => { if (label) setProviderLabel(label); }); reader.read();
    return reader.dispose;
  }, [client, provider, transport, phoneSettings]);
  const brain = modelLine({ runner, provider, account, model, launchReady, modelRequired: capabilities?.modelRequired }, providerLabel ? [providerLabel] : []);
  const [wakeText, setWakeText] = useState(wakeMessage ?? '');
  useEffect(() => { setWakeText(wakeMessage ?? ''); }, [wakeMessage]);
  const modes = (washRule?.modes || []).filter(mode => ['tokens', 'compactions'].includes(mode));
  const savedMode = modes.includes(autoWash?.by) ? autoWash.by : modes[0] || '';
  const fixedLimit = Number.isFinite(washRule?.fixedLimit) ? washRule.fixedLimit : null;
  const savedLimit = fixedLimit ?? autoWash?.limit;
  const [washMode, setWashMode] = useState(savedMode);
  const [washLimit, setWashLimit] = useState(formatWashLimit(savedLimit, savedMode)), [washSetup, setWashSetup] = useState(false);
  useEffect(() => { setWashMode(savedMode); setWashLimit(formatWashLimit(savedLimit, savedMode)); setWashSetup(false); }, [savedMode, savedLimit, autoWash?.enabled, modes.join(',')]);
  const limit = fixedLimit ?? (washLimit.trim() ? Number(washLimit) * (washMode === 'tokens' ? 1000 : 1) : NaN);
  const validLimit = Number.isSafeInteger(limit) && limit > 0 && modes.includes(washMode);
  const washInactive = autoWash?.enabled === true && autoWashActive === false, washOpen = autoWash?.enabled === true || washSetup;
  const washReady = typeof autoWash?.enabled === 'boolean';
  const saveWash = enabled => validLimit && washReady && change({ autoWash: { enabled, by: washMode, limit } });
  const toggleWash = () => {
    if (washSetup) { setWashMode(savedMode); setWashLimit(formatWashLimit(savedLimit, savedMode)); setWashSetup(false); return; }
    if (!autoWash?.enabled && !validLimit) { setWashSetup(true); return; }
    return validLimit ? saveWash(!autoWash.enabled) : change({ autoWash: { ...autoWash, enabled: false } });
  };
  const wakeTooLong = wakeText.length > 2000;
  const change = settings => {
    if (disabled) return;
    const revision = phoneSettings && client?.revision(), current = () => !phoneSettings || revision === client?.revision();
    return run(async () => {
      setNotice('');
      try {
        const result = await onSave(settings);
        if (phoneSettings && settings.model !== undefined && typeof result?.model !== 'string' && result?.model !== null) throw new Error('没有收到模型回执，请刷新后确认。');
        return result;
      } catch (failure) { throw { current, failure, fallback: '设置未保存，请重试。' }; }
    }, { onSuccess: result => {
      if (!current()) return;
      if (settings.model !== undefined) setModelOpen(false);
      setNotice(result?.restart?.queued ? '已保存，等这一轮结束后生效。' : '已保存。');
    } });
  };
  const install = () => {
    if (disabled || checking || installed !== false) return;
    return run(async () => {
      setNotice('');
      try { if (!(await onInstallKimiCu())?.opened) throw new Error(INSTALL_COPY.failed); }
      catch (failure) { throw { failure, fallback: '安装终端未打开，请重试。' }; }
    }, { onSuccess: () => { setInstallOpened(true); setNotice(INSTALL_COPY.notice); } });
  };
  const locked = disabled || saving || permissionConfirmation;
  const panel = id => tabPanel('settings', id, section);
  const sections = allSections.filter(([id]) => id !== 'files' || canWake);
  const note = phoneSettings && !mobile ? `仅用于这个窗口 · ${client.device().name} · ${client.device().role === 'main' ? '主设备' : '已关联设备'} · 关联码` : '仅用于这个窗口';
  return <Dialog className="window-settings settings-tabs-dialog" title={`${name}的窗口设置`} titleId="window-settings-title" closeLabel="关闭窗口设置" closeDisabled={saving} closeButtonRef={closeButton} initialFocusRef={closeButton} onCloseRequest={() => { if (!saving) onClose(); }}>
    {workspaceLink}
    <SettingsTabs idPrefix="settings" label="设置分类" sections={sections} current={section} onSelect={setSection} note={note} orientation={mobile ? 'horizontal' : 'vertical'}>
    <section {...panel('model')}>
      {(transport === 'local' || phoneSettings) ? <div className="window-setting-row"><div className={phoneSettings ? 'settings-model-control' : undefined}>{phoneSettings && capabilities?.modelSelection === true ? <ModelSelector mobile={phoneSettings} client={client} provider={provider} capabilities={capabilities} model={model} open={modelOpen} onOpenChange={setModelOpen} onSelect={value => change({ model: value })} disabled={locked} modelInputId={`settings-model-${windowId}`} /> : <><span aria-label="当前模型">{brain}</span>{!phoneSettings && <p>可以换型号、切换账号、登一个新号，或换成其他服务商</p>}</>}</div>{!phoneSettings && <Button variant="ghost" className="settings-install-link" disabled={saving || !onChangeBrain} onClick={() => { if (!saving) onChangeBrain?.(); }}>换模型</Button>}</div> : <p className="settings-measurements">回原电脑更改模型。</p>}
      {transport === 'local' && windowLimitations(capabilities).map(line => <p className="window-limitation" key={line}>{line}</p>)}
    </section>
    <section {...panel('tools')}>
    <div className="window-setting-row"><div><span id="permission-label">用工具前先问我</span><p>需要确认时，在对话里问你。</p><p id="permission-consequence" className={permissions === 'never' ? 'permissions-warning' : undefined}>关闭后，鼠会不经确认直接执行，包括发消息、改文件。</p></div><Switch aria-labelledby="permission-label" aria-describedby="permission-consequence" aria-checked={permissions !== 'never'} disabled={locked || !permissions} onClick={() => { if (!permissions || locked) return; if (phoneSettings && permissions !== 'never') setPermissionConfirmation(true); else return change({ permissions: permissions === 'never' ? 'ask' : 'never' }); }} /></div>
    {permissionConfirmation && <div className="mobile-setting-confirm" role="alertdialog" aria-label="确认关闭工具确认"><p>关掉以后它可能不问你就直接动手，确定吗？</p><Button onClick={() => setPermissionConfirmation(false)}>取消</Button><Button variant="danger" disabled={disabled || saving} onClick={() => { if (!permissionConfirmation || disabled || saving) return; setPermissionConfirmation(false); return change({ permissions: 'never' }); }}>确定关闭</Button></div>}
    {!phoneSettings && <>
      {remoteDevice && <div className="window-setting-row"><div><span id="kimi-cu-label">KimiCU</span><p>只在这台电脑的工位上有</p></div><span aria-labelledby="kimi-cu-label">这台没有</span></div>}
      {!phoneSettings && !remoteDevice && onReadKimiCu && <><div className="window-setting-row"><div><span id="kimi-cu-label">KimiCU</span><p>月之暗面的软件，让鼠看屏幕、操作 App。</p></div>{checking ? <LoadingState as="span">正在检测…</LoadingState> : installed === true ? <Switch aria-labelledby="kimi-cu-label" aria-checked={kimiCu !== false} disabled={locked || typeof kimiCu !== 'boolean'} onClick={() => typeof kimiCu === 'boolean' && change({ kimiCu: !kimiCu })} /> : installed === false ? <Button variant="ghost" className="settings-install-link" disabled={locked} onClick={() => setInstallInfo(!installInfo)} aria-expanded={installInfo}>未安装 · 安装</Button> : <Button variant="ghost" className="settings-install-link" onClick={readInstallation}>重新检测</Button>}</div>
      {checkError && <ErrorState>{checkError}</ErrorState>}
      {installInfo && installed !== true && <div className="settings-install-info"><p>{INSTALL_COPY.hint}</p><Button variant="ghost" className="settings-install-link" disabled={locked || checking || installed !== false || installOpened} onClick={install}>{installOpened ? INSTALL_COPY.opened : INSTALL_COPY.button}</Button><Button variant="ghost" className="settings-install-link" disabled={checking} onClick={readInstallation}>重新检测</Button></div>}</>}
    </>}
    </section>
    {canWake && <section {...panel('files')}>
    <fieldset className="mcp-settings">{wakeItems === null ? <>{wakeError ? <ErrorState>{wakeError}</ErrorState> : <LoadingState>正在读取开窗文件…</LoadingState>}{wakeError && <Button onClick={() => { setWakeNotice(''); wakeFiles.current?.read(); }}>重新读取开窗文件</Button>}</> : <><WakeFiles client={client} workspaceId={workspaceId} items={wakeItems} onChange={editFiles} onSkip={() => editFiles([])} disabled={locked} error={wakeError} /><Button disabled={locked} onClick={saveFiles}>保存开窗文件</Button>{wakeNotice && <p role="status">{wakeNotice}</p>}</>}</fieldset>
    </section>}
    <section {...panel('session')}>
    {!mobile && phoneSettings && <p className="profile-description">修改 SYSTEM.md / AGENTS.md：回那台电脑上做。</p>}
    {phoneSettings && <div className="settings-usage" role="region" aria-label="当前窗口用量"><UsageSummary context={context} /><UsageReadout quota={quota} speed={speed} compactions={compactions} /></div>}
      {capabilities?.idleShutdown === true && <div className="window-setting-row"><div><span id="idle-shutdown-label">闲置休眠</span><p>闲满一小时让小机的进程歇下，下一条消息来了自动叫醒，会话不丢。关掉后进程一直开着，多占一些内存。</p></div><Switch aria-labelledby="idle-shutdown-label" aria-checked={idleShutdown === true} disabled={locked || typeof idleShutdown !== 'boolean'} onClick={() => typeof idleShutdown === 'boolean' && change({ idleShutdown: !idleShutdown })} /></div>}
      {!phoneSettings && (context || Number.isSafeInteger(compactions)) && <p className="settings-measurements">当前上下文：{Number.isFinite(context?.tokens) ? `${(context.tokens / 1000).toLocaleString('en-US')}k` : '—'}{Number.isSafeInteger(compactions) && compactions >= 0 ? ` · 本会话已压缩：${compactions} 次` : ''}</p>}
      {(modes.length > 0 || washInactive) && <div className="auto-wash-setting">
        <div className="window-setting-row"><div><span id="auto-wash-label">自动洗脸</span><p>达到设定的数后，自动留下交接并换窗。</p></div><Switch aria-labelledby="auto-wash-label" aria-checked={washOpen} disabled={locked || !modes.length || !washReady} onClick={toggleWash} /></div>
        {washInactive && <p className="auto-wash-inactive" role="status">已停用：当前型号不适用，请重新设置</p>}
        {washOpen && modes.length > 0 && <div className="auto-wash-controls">
          {modes.length > 1 && <label htmlFor="auto-wash-mode">按什么洗脸<Field as="select" id="auto-wash-mode" value={washMode} disabled={locked} onChange={event => { setWashMode(event.target.value); setWashLimit(event.target.value === savedMode ? formatWashLimit(savedLimit, savedMode) : ''); }}>{modes.map(mode => <option key={mode} value={mode}>{mode === 'tokens' ? '上下文用量' : '压缩次数'}</option>)}</Field></label>}
          {(!phoneSettings || fixedLimit === null) && <label htmlFor="auto-wash-limit">{washMode === 'tokens' ? '上下文多少 k 时洗脸' : '压缩几次时洗脸'}<Field id="auto-wash-limit" type="number" inputMode={washMode === 'tokens' ? 'decimal' : 'numeric'} min={washMode === 'tokens' ? '0.001' : '1'} step={washMode === 'tokens' ? '0.001' : '1'} value={washLimit} disabled={locked || fixedLimit !== null} onChange={event => setWashLimit(event.target.value)} /></label>}
          {(fixedLimit === null || washInactive) && <Button variant="ghost" className="settings-install-link" disabled={locked || !washReady || !validLimit} onClick={() => saveWash(true)}>{phoneSettings ? '保存' : '保存洗脸阈值'}</Button>}
        </div>}
        {washOpen && fixedLimit !== null && <p className="settings-measurements">当前固定为 {fixedLimit / 1000}k。型号末尾加上 [1m] 后，可以自己填写阈值。</p>}
      </div>}
      {autoCompactAvailable === true && <div className="window-setting-row"><div><span id="auto-compact-label">自动压缩</span><p>开启后，上下文大约到 24.5 万时压缩，和 256k 型号一样。</p></div><Switch aria-labelledby="auto-compact-label" aria-checked={autoCompact === true} disabled={locked || typeof autoCompact !== 'boolean'} onClick={() => typeof autoCompact === 'boolean' && change({ autoCompact: !autoCompact })} /></div>}

      <HandoffModeSelector id="compact-kind" label="交接模式" options={handoffModes} value={compactKind} disabled={locked} onChange={value => change({ compactKind: value })} />
    </section>
    <section {...panel('wake')}>
      <div className="window-setting-row"><div><span id="lifetick-label">闲时叫醒</span><p>你最后一条私聊 50 分钟后，叫醒它一次。</p></div><Switch aria-labelledby="lifetick-label" aria-checked={lifetick} disabled={locked} onClick={() => change({ lifetick: !lifetick })} /></div>
      <div className="wake-message-setting"><label htmlFor="wake-message">叫醒时说的话</label><p id="wake-message-hint">留空就用出厂的叫醒话。</p><Field as="textarea" id="wake-message" rows={4} value={wakeText} disabled={locked} aria-describedby="wake-message-hint wake-message-count" aria-invalid={wakeTooLong || undefined} onChange={event => setWakeText(event.target.value)} placeholder="使用默认叫醒话" /><div className="wake-message-actions"><Button variant="ghost" className="settings-install-link" disabled={locked} onClick={() => { setWakeText(''); return change({ wakeMessage: null }); }}>恢复默认</Button>{wakeTooLong ? <ErrorState as="span" id="wake-message-count">最多 2000 字，请删减后保存。</ErrorState> : <span id="wake-message-count" className="wake-message-count">{wakeText.length} / 2000</span>}<Button variant="primary" disabled={locked || wakeTooLong} onClick={() => { if (!wakeTooLong) return change({ wakeMessage: wakeText.trim() ? wakeText : null }); }}>保存</Button></div></div>
    </section>
    {error && <ErrorState>{error}</ErrorState>}{saving || !permissions ? <LoadingState>{saving ? '正在处理…' : '正在读取设置…'}</LoadingState> : <p className="settings-save-note" role="status">{notice}</p>}
    </SettingsTabs>
  </Dialog>;
}
