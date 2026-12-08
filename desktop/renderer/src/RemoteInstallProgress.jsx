import React, { useEffect, useState } from 'react';
import { LoadingState } from './StatusMessage.jsx';
import Button from './Button.jsx';
import { byteSize } from './byteSize.js';

const steps = {
  inspect: ['看那台', '正在看看那台能不能装。'],
  fetch: ['下包', '正在把后台包下到这台电脑。'],
  send: ['送包', '正在把包送到那台。线路慢时可能要几分钟，字节在增加就是还在送。'],
  unpack: ['解包', '包已送到，正在那台解开。'],
  start: ['起', '正在让那台的后台起来。'],
  verify: ['核对', '正在等那台连回来，核对跑的是不是这版后台。'],
  rollback: ['换回', '新版没起来，正在换回旧版。'],
  cleanup: ['删旧版', '正在删旧版，保留现在这版和上一版。'],
};

export default function RemoteInstallProgress({ deviceId, bridge, step }) {
  const [transfer, setTransfer] = useState(null);
  useEffect(() => bridge.onInstallProgress?.(event => {
    if (event.deviceId === deviceId && event.step === step) setTransfer(event);
  }), [deviceId, bridge, step]);
  const [name, note] = steps[step];
  return <div className="remote-install-progress">
    <LoadingState>正在{name}…</LoadingState>
    <p>{note}</p>
    {['fetch', 'send'].includes(step) && <>
      <progress aria-label={`${name}进度`} max={transfer?.total || 1} value={transfer?.total ? transfer.bytes : undefined} />
      {transfer && <p className="remote-install-bytes">已{step === 'fetch' ? '下' : '送'} {byteSize(transfer.bytes)}{transfer.total != null && ` / 共 ${byteSize(transfer.total)}`}</p>}
    </>}
    <p className="remote-install-note">正在处理这台设备，请保持 App 和连接开着。</p>
    <Button disabled>正在{name}…</Button>
  </div>;
}
