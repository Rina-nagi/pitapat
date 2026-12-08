import React, { useEffect, useRef, useState } from 'react';
import Dialog from './Dialog.jsx';
import Button from './Button.jsx';
import CopyStatus from './CopyStatus.jsx';
import { Row } from './Layouts.jsx';
import useCopyText from './useCopyText.js';
import { ErrorState } from './StatusMessage.jsx';
import { useSubmit } from './useSubmit.js';
import './device-link.css';

export default function DeviceLinkCodeDialog({ bridge, onClose }) {
  const [issued, setIssued] = useState(null), [now, setNow] = useState(Date.now());
  const generation = useRef(0), { pending: busy, error, run } = useSubmit({ errorText: value => value.message });
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, []);
  const remaining = issued ? Math.max(0, Math.ceil((Date.parse(issued.expiresAt) - now) / 1000)) : 0;
  const expired = issued && remaining === 0;
  const { notice, copy } = useCopyText([issued, expired]);
  const close = () => { if (!busy) { generation.current++; setIssued(null); onClose(); } };
  const issue = () => run(async () => {
    generation.current++; setIssued(null);
    let reply;
    try { reply = await bridge.createDeviceLinkCode(); }
    catch { throw new Error('暂时拿不到出码结果，请检查这台的后台后再试。'); }
    if (!reply?.ok) throw new Error(reply?.error?.message || '没能取得关联码，请检查这台的后台后再试。');
    return reply.value;
  }, {
    onSuccess: value => { setNow(Date.now()); setIssued(value); },
  });
  const copyCode = () => {
    if (busy || !issued) return;
    const version = generation.current;
    return copy(issued.linkCode, { isValid: () => generation.current === version && Date.parse(issued.expiresAt) > Date.now(), fallback: '可以选中上面的完整关联码手动复制。' });
  };
  const countdown = [Math.floor(remaining / 3600), Math.floor(remaining % 3600 / 60), remaining % 60].map(value => String(value).padStart(2, '0')).join(':');
  return <Dialog title="关联一台设备" titleId="device-link-code-title" className="device-link-dialog" closeLabel="关闭关联码" closeDisabled={busy} onCloseRequest={close} actions={<>{issued && !expired && <Row gap="2" className="copy-action"><Button variant="primary" onClick={copyCode}>复制关联码</Button><CopyStatus>{notice}</CopyStatus></Row>}<Button variant={issued && !expired ? 'secondary' : 'primary'} busy={busy} onClick={issue}>{expired ? '重新生成关联码' : issued ? '重出一段关联码' : '生成关联码'}</Button><Button variant="ghost" disabled={busy} onClick={close}>关闭</Button></>}>
    <p>把完整关联码发给另一台，在那台 App 里选「关联到主设备」。两台都要在同一个 Tailscale 里，主设备电脑和 App 要保持开着。</p>
    {!issued && <p>会打开这台的 Tailscale 门，主设备才看得到这台，只在你自己的 tailnet 里。点「生成关联码」就算同意。</p>}
    {issued && !expired && <><pre className="device-link-code" aria-label="完整关联码">{issued.linkCode}</pre><p role="status">还剩 <b className="device-link-countdown">{countdown}</b> · 24 小时内有效，只能用一次</p><p>只发给你要关联的那台，别公开分享。</p></>}
    {expired && <p role="status">关联码过期了，请重新生成一段；旧码不能再复制。</p>}
    <p className="device-link-note">重出会顶掉上一段关联码。关掉这个对话框就不能再读出这段码；需要时重新生成。</p>
    {error && <ErrorState>{error}</ErrorState>}
  </Dialog>;
}
