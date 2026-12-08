import { loginText } from './login-text.js';
import React from 'react';
import Button from './Button.jsx';
import CopyStatus from './CopyStatus.jsx';
import { Row } from './Layouts.jsx';
import useCopyText from './useCopyText.js';

export default function LoginNotification({ notification, openLink }) {
  const { notice, copy: copyText } = useCopyText([notification?.type, notification?.userCode]);
  const copy = () => copyText(notification.userCode, { fallback: '可以选中验证码手动复制。' });
  const link = (url, label) => <a href={url} onClick={event => { event.preventDefault(); openLink(url); }}>{label}</a>;
  if (!notification) return null;
  if (notification.type === 'auth_url') return <div className="login-auth-box"><p>{loginText(notification.instructions) || '请在浏览器中继续登录。'}</p>{link(notification.url, '浏览器没有打开？点这里继续。')}</div>;
  if (notification.type === 'device_code') return <div className="login-auth-box"><p>请在验证页面输入此验证码。</p><strong className="login-device-code">{notification.userCode}</strong><Row gap="2" className="copy-action"><Button onClick={copy}>复制验证码</Button><CopyStatus>{notice}</CopyStatus></Row>{link(notification.verificationUri, '打开验证页面')}</div>;
  return <div className="login-notification" role="status"><p>{loginText(notification.message)}</p></div>;
}
