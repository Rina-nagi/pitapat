import React, { useEffect, useState } from 'react';
import { ErrorState, LoadingState } from './StatusMessage.jsx';
import Button from './Button.jsx';
import Field from './Field.jsx';
import DeviceConnectionStatus from './DeviceConnectionStatus.jsx';
import { onboardingModels } from './onboardingModels.js';
import { loginAccess, loginReady } from './loginTransport.js';
import { createOnboardingModelReader } from './onboardingReaders.js';
import DevicePrerequisites from './DevicePrerequisites.jsx';
import { createDevicePrerequisitesRead } from './devicePrerequisitesRead.js';
import { providerUsesPoints } from '../../../kit/launch-options.mjs';
import { cannotLoginText, loginCopy, pointsText } from './login-text.js';

export default function OnboardingModel({ client, device, workspaceId, onChoose, onLogin, onSettings, onBack, onRetry, notice, pendingResult }) {
  const [result, setResult] = useState(null), [error, setError] = useState(''), [attempt, setAttempt] = useState(0);
  const [choice, setChoice] = useState(''), [provider, setProvider] = useState('');
  useEffect(() => {
    setResult(null); setError(''); setChoice('');
    if (!loginReady(device)) return;
    const reader = createOnboardingModelReader(client, device.id);
    reader.subscribe(({ data, error }) => {
      if (error) setError('读不到这台的登录状态，请再试一次。');
      if (!data) return;
      setResult(data);
      setProvider(data.providers.find(item => item.authTypes?.includes('oauth'))?.id || '');
    });
    void reader.read(); return reader.dispose;
  }, [client, device, attempt]);
  const [prerequisites, setPrerequisites] = useState(null);
  useEffect(() => {
    setPrerequisites(null);
    if (!loginReady(device)) return;
    const store = createDevicePrerequisitesRead(client);
    const unsubscribe = store.subscribe(setPrerequisites);
    store.select(true);
    void store.read();
    return () => { unsubscribe(); store.dispose(); };
  }, [client, device?.id, device?.state, attempt]);
  const { subscriptions, apis, points } = onboardingModels(result?.providers || []);
  const rows = subscriptions.length || points.length ? [...subscriptions, ...points] : apis;
  const selected = rows.find(row => row.key === choice);
  const available = loginReady(device), access = loginAccess(device);
  return <><h1>{pendingResult ? '确认已建窗口' : result && !rows.length ? '先登录一家' : '这台已经能用哪些模型？'}</h1><p>{device?.name} · {workspaceId} · 型号先用默认。</p>
    <DevicePrerequisites data={prerequisites} className="onboarding-note" />
    {notice && !pendingResult && <p role="status">{notice}</p>}
    {!available ? <><ErrorState>{device?.state !== 'ready' ? '连不上那台了' : access === 'allowed' ? loginCopy.deviceOffline : `${cannotLoginText(access)}。`}</ErrorState>{device?.state === 'ready' && access === 'linked_device' && <p>先到那台上登录模型、建好主 agent，再回来点「换设备」选它，就会直接打开那台的主窗。也可以换回这台电脑来建。</p>}</> : error ? <ErrorState>{error}</ErrorState> : pendingResult ? <p role="status">窗口已经建好，请先确认上方的建窗结果。</p> : !result ? <LoadingState>正在读取登录状态…</LoadingState> : rows.length ? <><div className="onboarding-options">{rows.map(row => <Button key={row.key} variant="ghost" aria-pressed={choice === row.key} onClick={() => setChoice(row.key)}><span>{row.name}<small>{providerUsesPoints(row.model.provider) ? '按量 · 扣账号点数' : row.model.metered ? '按量付费' : '订阅已可用'}</small></span></Button>)}</div><p className="onboarding-note">只检测选中设备。Codex 命令行自身的登录不等于 Pitapat 已经能用。</p>
      <Button variant="primary" disabled={!selected} onClick={() => onChoose(selected.model)}>{selected && providerUsesPoints(selected.model.provider) ? pointsText(selected.model.provider).mainConsent : subscriptions.length || points.length ? '使用选中的，继续配说明书' : '允许这个主窗用 API'}</Button></> : <><p>{result.providers.some(item => providerUsesPoints(item.id)) ? '这台还没有已登录的模型。' : '这台没有 Pitapat 能用的订阅。'}</p><Field id="onboarding-provider" as="select" label="服务" value={provider} onChange={event => setProvider(event.target.value)}>{result.providers.filter(item => item.authTypes?.includes('oauth')).map(item => <option key={item.id} value={item.id}>{item.name || item.id}</option>)}</Field><p>型号：默认。登录弹窗会创建窗口；后面的引导接着用这个窗口。</p><Button variant="primary" disabled={!provider} onClick={() => onLogin(provider)}>登录</Button></>}
    <p className="onboarding-note">API 按量付费，默认不用。保存了钥匙也不等于同意调用。</p><div className="onboarding-actions">{device?.state !== 'ready' ? <DeviceConnectionStatus device={device} onRetry={onRetry} retryLabel="再试一次" /> : error && <Button onClick={() => setAttempt(value => value + 1)}>再试一次</Button>}<Button variant="ghost" onClick={onSettings}>API 去设置单独填</Button><Button variant="ghost" onClick={onBack}>换设备</Button></div></>;
}
