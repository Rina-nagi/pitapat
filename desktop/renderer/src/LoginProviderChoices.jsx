import React, { useState } from 'react';
import Button from './Button.jsx';
import Field from './Field.jsx';
import { apiProviderGroups, apiProviderStatus } from './login-api-settings.js';
import { loginCopy, providerAuthText } from './login-text.js';

function Choice({ provider, method, selected, onClick }) {
  return <Button variant="card" className="login-option" aria-pressed={selected} onClick={onClick}>
    <span>{method === 'account' && provider.id === 'openai' ? 'ChatGPT' : provider.name}<small>{providerAuthText(provider, method === 'account' ? 'oauth' : 'api_key')}</small>
      {method === 'account' && provider.id === 'openai' && <><small>{loginCopy.openaiAccountNote}</small><small>{loginCopy.openaiQuotaNote}</small></>}
      {method === 'account' && provider.id === 'openai-codex' && <small>{loginCopy.codexLegacyNote}</small>}
    </span>
  </Button>;
}

export default function LoginProviderChoices({ method, providers, selected, onAccount, onPreset, onCustom, onRelay, onDirect, onEdit }) {
  const [filter, setFilter] = useState('');
  const [expanded, setExpanded] = useState(false);
  const groups = apiProviderGroups(providers);
  if (method === 'account') return <div className="login-options login-scroll-options">
    {groups.account.map(provider => <Choice key={provider.id} provider={provider} method={method} selected={selected === provider.id} onClick={() => onAccount(provider.id)} />)}
    {!groups.account.length && <p>{loginCopy.emptyProviders}</p>}
  </div>;
  const custom = expanded ? groups.custom : groups.custom.slice(0, 5);
  const presets = groups.presets.filter(provider => provider.name.toLocaleLowerCase().includes(filter.toLocaleLowerCase()));
  return <div className="login-provider-groups">
    <section><h3>Claude API</h3><div className="login-provider-grid">
      {groups.anthropic && <Button variant="card" className="login-provider-card" onClick={() => onPreset(groups.anthropic.id, 'official')}><strong>Anthropic 官方</strong><span>填 Anthropic key，创建 pi 窗口。</span></Button>}
      <Button variant="card" className="login-provider-card" onClick={onRelay}><strong>Claude 中转站</strong><span>自定义网址，使用 Claude 格式。</span></Button>
    </div></section>
    <section><h3>自定义</h3><Button variant="card" className="login-provider-card login-provider-card-wide" onClick={onCustom}><strong>添加服务商</strong><span>填写名字、格式、网址、模型和上下文长度。</span></Button></section>
    {!!groups.custom.length && <section><h3>我加的</h3><div className="login-custom-providers">{custom.map(provider => {
      const status = apiProviderStatus(provider);
      return <article className="login-custom-provider" key={provider.id}><div><strong>{provider.name}</strong><span>{provider.magpie === true ? '使用本机 magpie 的供应商和模型' : `${status.stored ? '已存钥匙' : '没存钥匙'} · ${provider.api === 'anthropic-messages' ? 'Claude 格式' : 'OpenAI 格式'}`}</span></div><div>{status.usable && <Button size="compact" onClick={() => onDirect(provider.id)}>直接用</Button>}{provider.magpie !== true && <Button size="compact" onClick={() => onEdit(provider.id)}>改设置</Button>}</div></article>;
    })}</div>{groups.custom.length > 5 && <Button variant="disclosure" className="login-provider-toggle" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>{expanded ? '收起' : `查看全部（${groups.custom.length}）`}</Button>}</section>}
    <section><h3>预设</h3><Field aria-label={loginCopy.filterProviders} placeholder={loginCopy.filterProviders} value={filter} onChange={event => setFilter(event.target.value)} /><div className="login-options login-scroll-options login-other-providers">{presets.map(provider => <Choice key={provider.id} provider={provider} method={method} selected={false} onClick={() => onPreset(provider.id, 'preset')} />)}{!presets.length && <p>{loginCopy.emptyProviders}</p>}</div></section>
  </div>;
}
