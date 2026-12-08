import React, { useEffect, useState } from 'react';
import Button from './Button.jsx';
import { EmptyState, ErrorState, LoadingState } from './StatusMessage.jsx';

export default function OnboardingTailscale({ source, onConnect, onSsh, onBack, busy }) {
  const [result, setResult] = useState(null), [address, setAddress] = useState('');
  useEffect(() => {
    let current = true;
    source.listTailscalePeers().then(value => { if (current) setResult(value); }).catch(() => { if (current) setResult({ state: 'error' }); });
    return () => { current = false; };
  }, [source]);
  const peers = result?.state === 'ok' ? result.peers : [];
  const selected = peers?.find(peer => peer.address === address);
  const notice = !result ? <LoadingState>正在读取 Tailscale 里的设备…</LoadingState> : {
    'not-installed': <p role="status">这台电脑没找到 Tailscale，可以直接填 SSH 地址。</p>,
    'not-running': <p role="status">Tailscale 还没登录或没在运行，先把两台加入同一网络。</p>,
    error: <ErrorState>没能读到 Tailscale 里的设备，可以改填 SSH 地址。</ErrorState>,
  }[result.state] || (!peers?.length ? <EmptyState>这个网络里还没有别的设备。</EmptyState> : <p role="status">两台先加入同一网络。选中的地址会交给 SSH 连接，不代表后台已经装好。</p>);
  return <><h1>从 Tailscale 选一台</h1>{notice}
    <div className="onboarding-options">{peers?.map(peer => <Button variant="ghost" key={peer.address} aria-pressed={address === peer.address} disabled={busy} onClick={() => setAddress(peer.address)}><span>{peer.name}<small>{peer.os || '系统未知'} · {peer.online ? '在线' : '不在线'} · {peer.address}</small></span></Button>)}</div>
    <div className="onboarding-actions"><Button variant="primary" disabled={!selected || busy} onClick={() => onConnect(selected.address, selected.name)}>连接这台</Button><Button variant="ghost" disabled={busy} onClick={() => onSsh(selected?.address || '')}>改填 SSH 地址</Button><Button variant="ghost" disabled={busy} onClick={onBack}>返回</Button></div></>;
}
