import React, { useEffect, useState } from 'react';
import Button from './Button.jsx';
import CopyStatus from './CopyStatus.jsx';
import { Row } from './Layouts.jsx';
import useCopyText from './useCopyText.js';
import { useSubmit } from './useSubmit.js';
import { ErrorState } from './StatusMessage.jsx';
import { deviceConnection, deviceOperationError, retrySeconds, startingSeconds } from './deviceConnection.js';

export default function DeviceConnectionStatus({ device, onRetry, onEnable, expanded = false, showExtra = false, showStartingSeconds = false, retryLabel = '现在重连' }) {
  const status = deviceConnection(device);
  const enable = (device?.state === 'disabled' || device?.reason === 'user') && !!onEnable;
  const [now, setNow] = useState(Date.now);
  const { pending: busy, error, run } = useSubmit({ errorText: deviceOperationError });
  const { notice, copy } = useCopyText([device?.id, status.command, expanded]);
  const counting = showStartingSeconds && startingSeconds(device) !== null;
  const ticking = (status.retry && device?.retryAt != null) || counting;
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking, device?.retryAt, device?.startingSince]);
  const retry = () => {
    if (enable || (status.retry && onRetry)) return run(() => (enable ? onEnable : onRetry)(device.id));
  };
  const seconds = retrySeconds(device, now);
  return <div className="device-connection-status">
    <span>{counting ? `${status.text}（已 ${startingSeconds(device, now)} 秒）` : status.text}</span>
    {(expanded || showExtra) && status.extra && <p>{status.extra}</p>}
    {expanded && device?.detail && device.detail !== status.text && <p className="device-note">{device.detail}</p>}
    {expanded && status.command && <Row gap="2" className="copy-action"><button type="button" className="device-copy-command" onClick={() => copy(status.command, { fallback: '可以选中这条命令手动复制。' })}><code>{status.command}</code><span>复制</span></button><CopyStatus>{notice}</CopyStatus></Row>}
    {(status.retry || enable) && <span className="device-retry">{seconds !== null && <span>{seconds} 秒后再试</span>}{(enable || onRetry) && <Button disabled={busy} onClick={retry}>{busy ? '正在重连…' : enable ? '连上' : device?.kind === 'link' ? '重试这台连接' : retryLabel}</Button>}</span>}
    {error && <ErrorState>{error}</ErrorState>}
  </div>;
}
