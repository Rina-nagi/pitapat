import React, { useRef } from 'react';
import Dialog from './Dialog.jsx';
import Button from './Button.jsx';

export default function PhoneConfirmDialog({ confirmation, pending, onCancel, onConfirm }) {
  const cancel = useRef(null);
  const enable = confirmation.kind === 'enable';
  return <Dialog className="phone-confirm" title={enable ? '允许 Pitapat 管理手机入口吗？' : `收回“${confirmation.phone.name}”吗？`} titleId="phone-confirm-title" initialFocusRef={cancel} onCloseRequest={() => { if (!pending) onCancel(); }} actions={<><Button ref={cancel} autoFocus disabled={pending} onClick={onCancel}>先不做</Button><Button variant="primary" disabled={pending} onClick={onConfirm}>{pending ? '正在处理…' : enable ? '同意，准备入口' : '收回这台'}</Button></>}>
    {enable ? <><p>将开启这个手机入口：</p><p className="phone-address">{confirmation.url}</p><p>只有你自己的 Tailscale 网络内、有访问权限的设备能连，不向公网开放。</p><p>以后每次打开 Pitapat，会跟着本轮后台端口更新自己的转发；发现别的配置占用时先停下，不会覆盖。</p></> : <><p>这台手机会立刻断开，推送也不再来。以后想再用，需要重新扫码。</p><p>其他手机不受影响。</p></>}
  </Dialog>;
}
