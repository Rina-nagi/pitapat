import React, { useState } from 'react';
import { apiFormats } from './login-api-settings.js';
import { loginCopy, loginText } from './login-text.js';
import Field from './Field.jsx';
import { ErrorState, LoadingState } from './StatusMessage.jsx';
import Button from './Button.jsx';
import Switch from './Switch.jsx';
import MagpieModelChoice from './MagpieModelChoice.jsx';

const optionLabels = { retry: '再填一次', store: '先存着（没测通）', cancel: '不登了' };

export default function LoginApiSettings({ draft, models, errors, probeError, probing, saving, busy, disconnected, prompt, notice, saveLabel = '测试并保存', savingLabel = '正在测试…', onSet, onProbe, onSave, onRespond }) {
  const [key, setKey] = useState('');
  if (!draft) return <LoadingState>正在读取 API 设置…</LoadingState>;
  if (draft.kind === 'magpie') return <MagpieModelChoice draft={draft} models={models} disabled={busy || disconnected} onSet={onSet} onContinue={() => onSave('')} />;
  const preset = ['preset', 'official'].includes(draft.kind);
  const relay = draft.kind === 'relay';
  const waiting = busy && !prompt;
  const settingsBlocked = saving || busy || disconnected;
  const keyBlocked = waiting || disconnected || (saving && !prompt);
  const submit = () => {
    const value = key;
    setKey('');
    if (prompt?.type === 'secret') void onRespond(prompt.id, value);
    else void onSave(value);
  };
  return <div className="login-api-settings">
    {draft.kind === 'fork' && <p className="login-api-fork" role="note">网址改了，会另存为新的服务商；原来那家不会改。</p>}
    <Field id="login-api-name" label="服务商名字" error={errors.name} value={draft.name} readOnly={preset} disabled={settingsBlocked} onChange={event => onSet('name', event.target.value)} />
    <Field as="select" id="login-api-format" label="接口格式" error={errors.api} value={draft.api} disabled={settingsBlocked || preset || relay} onChange={event => onSet('api', event.target.value)}>{apiFormats.map(format => <option key={format.id} value={format.id}>{format.label}</option>)}</Field>
    <Field id="login-api-url" label="网址" error={errors.baseUrl} value={draft.baseUrl} disabled={settingsBlocked} onChange={event => onSet('baseUrl', event.target.value)} />
    <Field id="login-api-key" label="key" error={errors.key} aria-label="API key" type="password" autoComplete="off" spellCheck={false} value={key} disabled={keyBlocked} placeholder={draft.kind === 'edit' && draft.credential === 'key' ? '留空继续用已存钥匙；填写会测试后替换' : draft.credential === 'key' ? '已存钥匙不会回填；保存时请重新填写' : '不会显示或回填已存的钥匙'} onChange={event => setKey(event.target.value)} />
    {!preset && <Button className="login-probe" disabled={probing || settingsBlocked} onClick={() => onProbe(key)}>{probing ? '正在读取模型…' : '读取模型'}</Button>}
    {probeError && <ErrorState>{probeError}</ErrorState>}
    {preset ? <Field as="select" id="login-api-model" label="选择模型" error={errors.model} aria-label="选择模型" value={models.some(model => model.id === draft.model) ? draft.model : ''} disabled={settingsBlocked} onChange={event => onSet('model', event.target.value)}><option value="">请选择</option>{models.map(model => <option key={model.id} value={model.id}>{model.name || model.id} · {model.id}</option>)}</Field> : <>
      {!!models.length && <Field as="select" id="login-api-model-list" label="读到的模型" aria-label="读到的模型" value={models.find(model => model.id === draft.model.trim())?.id || ''} disabled={settingsBlocked} onChange={event => onSet('model', event.target.value)}><option value="">手填模型</option>{models.map(model => <option key={model.id} value={model.id}>{model.name || model.id} · {model.id}</option>)}</Field>}
      <Field id="login-api-model-id" label="模型 ID" error={errors.model} value={draft.model} disabled={settingsBlocked} onChange={event => onSet('model', event.target.value)} />
    </>}
    <Field id="login-api-context" label="上下文长度" hint="不填时按 128,000 tokens 使用（pi 默认）。" error={errors.contextWindow} inputMode="numeric" value={draft.contextWindow} disabled={settingsBlocked} placeholder="128000" onChange={event => onSet('contextWindow', event.target.value)} />
    {!preset && <div className="login-api-reasoning"><div><span id="login-api-reasoning-label">会思考</span><p id="login-api-reasoning-hint">打开后，窗口里设的思考档位会发给这个模型；对方不认这个参数会报错，关掉就好。</p></div><Switch aria-labelledby="login-api-reasoning-label" aria-describedby="login-api-reasoning-hint" aria-checked={draft.reasoning} disabled={settingsBlocked} onClick={() => onSet('reasoning', !draft.reasoning)} /></div>}
    {!preset && <div className="login-api-reasoning"><div><span id="login-api-image-label">能看图</span><p id="login-api-image-hint">打开后，窗口里读到的图片会发给这个模型；对方不收图会报错，关掉就好。</p></div><Switch aria-labelledby="login-api-image-label" aria-describedby="login-api-image-hint" aria-checked={draft.input.includes('image')} disabled={settingsBlocked} onClick={() => onSet('input', draft.input.includes('image') ? ['text'] : ['text', 'image'])} /></div>}
    {notice?.type === 'progress' && busy && <p className="login-auth-status" role="status">{loginText(notice.message)}{loginCopy.testingSuffix}</p>}
    {prompt?.type === 'secret' && <ErrorState>{loginText(prompt.message)}</ErrorState>}
    {prompt?.type === 'select' && <section className="login-api-choice"><p>{loginText(prompt.message)}</p><div>{(prompt.options || []).map(option => <Button key={option.id} disabled={disconnected} onClick={() => onRespond(prompt.id, option.id)}>{optionLabels[option.id] || option.label}</Button>)}</div></section>}
    {prompt?.type !== 'select' && <Button variant="primary" className="login-api-save" disabled={saving && !prompt || disconnected || (prompt?.type === 'secret' && !key)} onClick={submit}>{prompt?.type === 'secret' ? '再测试' : saving ? savingLabel : saveLabel}</Button>}
  </div>;
}
