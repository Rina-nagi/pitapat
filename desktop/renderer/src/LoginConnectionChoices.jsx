import React from 'react';
import Button from './Button.jsx';

export default function LoginConnectionChoices({ method, apiEnabled, apiReason, onChoose }) {
  return <div className="login-connection-choices">
    <Button variant="card" className="login-connection-card" aria-pressed={method === 'account'} onClick={() => onChoose('account')}>
      <strong>登录账号</strong><span>用浏览器登录已有账号，适合订阅和账号授权。</span>
    </Button>
    <Button variant="card" className="login-connection-card" aria-pressed={method === 'api'} disabled={!apiEnabled} onClick={() => onChoose('api')}>
      <strong>填 API</strong><span>{apiEnabled ? '用本机的 magpie 自动拉取模型，或手动填写 API 设置和 key。' : apiReason}</span>
    </Button>
  </div>;
}
