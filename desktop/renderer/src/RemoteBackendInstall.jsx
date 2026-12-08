import React, { useRef, useState } from 'react';
import Button from './Button.jsx';
import { ErrorState } from './StatusMessage.jsx';
import { useSubmit } from './useSubmit.js';
import RemoteInstallProgress from './RemoteInstallProgress.jsx';
import UpgradeBackendDialog from './UpgradeBackendDialog.jsx';
import './remote-install.css';

function Installation({ device, client, bridge, onOpenTerminal, onOpenSettings }) {
  const { install } = device;
  const [confirm, setConfirm] = useState(false), [refusal, setRefusal] = useState(null);
  const current = useRef(null);
  current.current = { device, bridge };
  const { pending, error, run } = useSubmit({ errorText: error => error.message });
  const request = action => {
    setConfirm(false);
    if (current.current.device.install?.progress || current.current.device.install?.offer !== action) return;
    return run(() => {
      setRefusal(null);
      return current.current.bridge[action === 'install' ? 'installBackend' : 'upgradeBackend']();
    }, { onSuccess: reply => setRefusal(reply.ok ? null : reply.reason) });
  };
  const rejection = !install.progress && (error || (refusal !== install.result?.text && refusal));
  return <div className="remote-install" aria-label="装后台">
    {install.progress ? <RemoteInstallProgress key={`${device.id}:${install.progress.step}`} deviceId={device.id} bridge={bridge} step={install.progress.step} /> : <>
      {install.result && (install.result.ok ? <p className="remote-install-result" role="status">{install.result.text}</p> : <ErrorState>{install.result.text}</ErrorState>)}
      {install.reason && <p>{install.reason}</p>}
      {install.offer === 'install' && <><p>{install.kind === 'app' ? '重新装这一版后台并让它起来；起不来会换回上一版。' : '装到那台这个用户自己的家里，成为这个用户的后台服务。安装本身不用管理员密码。'}</p><Button variant="primary" disabled={pending} onClick={() => request('install')}>替我装上</Button></>}
      {install.offer === 'upgrade' && <><p>那台在跑 {install.version}，App 是 {install.appVersion}。升级要重启后台，会打断正在干活的小机。</p><Button variant="primary" disabled={pending || !bridge.upgradeBackend} onClick={() => setConfirm(true)}>升级到 {install.appVersion}</Button></>}
      {install.offer === 'update_app' && <><p>那台的后台比这个 App 新。先更新 App，不给那台降级。</p><Button onClick={onOpenSettings}>先更新 App</Button></>}
      {rejection && <ErrorState>{rejection}</ErrorState>}
      {install.result && (install.linger === false || install.linger === null) && <div className="remote-install-linger">
        <p>{install.linger === false ? '那台退出登录以后，后台就会停。' : '没能读到那台退出登录以后，后台还能不能继续跑。'}想让断开以后也接着跑，需要在那台开一个设置，要用那台的管理员密码。</p>
        {install.lingerCommand && onOpenTerminal && <Button onClick={() => onOpenTerminal(install.lingerCommand)}>在终端里打好</Button>}
        <p className="remote-install-note">只打好命令，不替你回车；密码由你在终端里输入。</p>
      </div>}
    </>}
    {confirm && !install.progress && install.offer === 'upgrade' && <UpgradeBackendDialog device={device} client={client} onClose={() => setConfirm(false)} onConfirm={() => request('upgrade')} />}
  </div>;
}

export default function RemoteBackendInstall({ device, client, bridge, mobileView, onOpenTerminal, onOpenSettings }) {
  if (mobileView || !device?.install || typeof bridge?.installBackend !== 'function') return null;
  return <Installation key={device.id} device={device} client={client} bridge={bridge} onOpenTerminal={onOpenTerminal} onOpenSettings={onOpenSettings} />;
}
