import test from 'node:test';
import assert from 'node:assert/strict';
import { mountLoginImport, text } from './login-import-fixture.mjs';
import {
  apiProviderGroups,
  apiProviderStatus,
  createApiDraft,
  editApiDraft,
  modelProbeError,
  providerPayload,
  validateApiDraft,
} from '../src/login-api-settings.js';

const providers = [
  { id: 'claude', name: 'Claude', authTypes: ['oauth'], loggedIn: true },
  { id: 'anthropic', name: 'Anthropic', authTypes: ['api_key'], baseUrl: 'https://api.anthropic.com', api: 'anthropic-messages' },
  { id: 'kimi-coding', name: 'Kimi', authTypes: ['api_key', 'oauth'], baseUrl: 'https://api.kimi.com/coding/v1', api: 'anthropic-messages' },
  { id: 'deepseek', name: 'DeepSeek', authTypes: ['api_key'], baseUrl: 'https://api.deepseek.com', api: 'openai-completions' },
  { id: 'mousecrew-one', name: 'My Relay', authTypes: ['api_key'], custom: true, loggedIn: true, credential: 'environment', baseUrl: 'https://relay.example/v1', api: 'openai-completions' },
  { id: 'mousecrew-two', name: 'Stored Relay', authTypes: ['api_key'], custom: true, loggedIn: true, credential: 'key', baseUrl: 'https://stored.example/v1', api: 'anthropic-messages' },
];

test('API provider groups keep Anthropic only in Claude API and account providers only in oauth', () => {
  const groups = apiProviderGroups(providers);
  assert.deepEqual(groups.account.map(item => item.id), ['claude', 'kimi-coding']);
  assert.equal(groups.anthropic.id, 'anthropic');
  assert.deepEqual(groups.custom.map(item => item.id), ['mousecrew-one', 'mousecrew-two']);
  assert.deepEqual(groups.presets.map(item => item.id), ['kimi-coding', 'deepseek']);
  assert.equal(groups.presets.some(item => item.id === 'anthropic'), false);
});

test('stored wording uses credential while direct use uses loggedIn', () => {
  assert.deepEqual(apiProviderStatus(providers[4]), { stored: false, usable: true });
  assert.deepEqual(apiProviderStatus(providers[5]), { stored: true, usable: true });
  assert.deepEqual(apiProviderStatus({ credential: 'key', loggedIn: false }), { stored: true, usable: false });
});

test('changing a preset URL forks a new custom provider and restoring it restores every preset field', () => {
  const preset = providers.find(item => item.id === 'deepseek');
  const original = structuredClone(preset);
  const draft = createApiDraft({ kind: 'preset', provider: preset, model: { id: 'deepseek-v4-pro', contextWindow: 128000 } });
  let forked = editApiDraft(draft, 'baseUrl', 'https://relay.example/v1');
  assert.equal(forked.kind, 'fork');
  assert.equal(forked.sourceProviderId, 'deepseek');
  assert.equal(forked.name, '');
  assert.equal(forked.api, 'openai-completions');
  assert.equal(forked.model, 'deepseek-v4-pro');
  forked = editApiDraft(forked, 'api', 'anthropic-messages');
  forked = editApiDraft(forked, 'model', 'relay-model');
  forked = editApiDraft(forked, 'contextWindow', '64000');
  const restored = editApiDraft(forked, 'baseUrl', preset.baseUrl);
  assert.deepEqual({ kind: restored.kind, name: restored.name, api: restored.api, model: restored.model, contextWindow: restored.contextWindow }, {
    kind: 'preset', name: 'DeepSeek', api: 'openai-completions', model: 'deepseek-v4-pro', contextWindow: '128000',
  });
  assert.deepEqual(preset, original);
});

test('Claude relay format stays Claude even if a caller tries to change it', () => {
  const draft = createApiDraft({ kind: 'relay' });
  assert.equal(draft.api, 'anthropic-messages');
  assert.equal(editApiDraft(draft, 'api', 'openai-completions').api, 'anthropic-messages');
  assert.equal(validateApiDraft({ ...draft, name: 'Relay', baseUrl: 'https://relay.example/v1', model: 'claude-test', api: 'openai-completions' }, providers).api, 'Claude 中转站只能使用 Claude 格式。');
});

test('custom validation catches duplicate names, credential URLs and model/context mistakes by field', () => {
  const draft = createApiDraft({ kind: 'custom' });
  const invalid = {
    ...draft,
    name: ' stored relay ',
    baseUrl: 'https://user:pass@example.test/v1',
    model: ' ',
    contextWindow: '-3',
  };
  assert.deepEqual(validateApiDraft(invalid, providers), {
    name: '这个名字已经有人用了。',
    baseUrl: '网址只能用 http(s)，不能带用户名或密码。',
    model: '请填写模型 ID。',
    contextWindow: '上下文长度要填正整数，或者留空。',
  });
});

test('provider payload contains one selected model and omits a blank context window', () => {
  const draft = {
    ...createApiDraft({ kind: 'custom' }),
    name: '  New Relay  ', baseUrl: 'https://relay.example/v1/', api: 'anthropic-messages', model: ' claude-test ', contextWindow: '',
  };
  assert.deepEqual(providerPayload(draft), {
    name: 'New Relay', baseUrl: 'https://relay.example/v1/', api: 'anthropic-messages', models: [{ id: 'claude-test', reasoning: false, input: ['text'] }],
  });
  assert.deepEqual(providerPayload({ ...draft, contextWindow: '200000' }).models, [{ id: 'claude-test', contextWindow: 200000, reasoning: false, input: ['text'] }]);
});

test('reasoning follows the draft, is always explicit for custom models and restores with the original URL', () => {
  for (const kind of ['custom', 'relay', 'edit', 'fork']) {
    const draft = createApiDraft({ kind, provider: providers[5], model: { id: 'thinking-model', reasoning: true } });
    assert.equal(draft.reasoning, true);
    assert.equal(providerPayload(draft).models[0].reasoning, true);
    const off = editApiDraft(draft, 'reasoning', false);
    assert.equal(providerPayload(off).models[0].reasoning, false);
    assert.equal(editApiDraft(off, 'model', 'other-model').reasoning, false);
    assert.equal(editApiDraft(draft, 'model', 'other-model').reasoning, true);
    assert.equal(createApiDraft({ kind }).reasoning, false);
  }
  for (const kind of ['preset', 'official']) for (const reasoning of [true, false]) {
    const provider = providers[1];
    const draft = createApiDraft({ kind, provider, model: { id: 'catalog-model', contextWindow: 200000, reasoning } });
    const expected = { name: provider.name, baseUrl: provider.baseUrl, api: provider.api, models: [{ id: 'catalog-model', contextWindow: 200000 }] };
    assert.deepEqual(providerPayload(draft), expected);
    let forked = editApiDraft(draft, 'baseUrl', 'https://fork.example/v1');
    assert.equal(providerPayload(forked).models[0].reasoning, reasoning);
    forked = editApiDraft(forked, 'reasoning', !reasoning);
    const restored = editApiDraft(forked, 'baseUrl', provider.baseUrl);
    assert.equal(restored.reasoning, reasoning);
    assert.deepEqual(providerPayload(restored), expected);
  }
});

test('image input hydrates the switch and follows its changes without changing reasoning', t => {
  for (const input of [undefined, ['text'], ['text', 'image']]) {
    const draft = createApiDraft({ kind: 'edit', provider: providers[5], model: { id: 'image-model', reasoning: true, input } });
    const expected = input?.includes('image') === true;
    let next;
    const h = mountLoginImport('LoginApiSettings.jsx', { draft, models: [], errors: {}, onSet: (field, value) => { next = editApiDraft(draft, field, value); } });
    t.after(h.close);
    const tree = h.render(), toggle = h.nodes(tree).find(node => node.props['aria-labelledby'] === 'login-api-image-label');
    assert.equal(toggle.props['aria-checked'], expected);
    assert.equal(toggle.props['aria-describedby'], 'login-api-image-hint');
    assert.ok(text(tree).includes('打开后，窗口里读到的图片会发给这个模型；对方不收图会报错，关掉就好。'));
    toggle.props.onClick();
    assert.deepEqual(Array.from(providerPayload(next).models[0].input), expected ? ['text'] : ['text', 'image']);
    assert.equal(providerPayload(next).models[0].reasoning, true);
    assert.equal(h.nodes(h.render({ draft: next })).find(node => node.props['aria-labelledby'] === 'login-api-image-label').props['aria-checked'], !expected);
    const blocked = h.nodes(h.render({ saving: true })).find(node => node.props['aria-labelledby'] === 'login-api-image-label');
    assert.equal(blocked.props.disabled, true);
  }
});

test('custom image input is explicit and a model choice does not infer its capability', () => {
  for (const kind of ['custom', 'relay', 'edit', 'fork']) {
    const draft = createApiDraft({ kind, model: { id: 'image-model', input: ['text', 'image'] } });
    assert.deepEqual(providerPayload(draft).models[0].input, ['text', 'image']);
    const off = editApiDraft(draft, 'input', ['text']);
    assert.deepEqual(providerPayload(off).models[0].input, ['text']);
    assert.deepEqual(editApiDraft(off, 'model', 'other-model').input, ['text']);
    assert.deepEqual(editApiDraft(draft, 'model', 'other-model').input, ['text', 'image']);
    assert.deepEqual(providerPayload(createApiDraft({ kind })).models[0].input, ['text']);
  }
});

test('preset and official hide image input, omit it from payloads and restore it with the URL', t => {
  for (const kind of ['preset', 'official']) for (const input of [['text'], ['text', 'image']]) {
    const provider = providers[1];
    const draft = createApiDraft({ kind, provider, model: { id: 'catalog-model', input } });
    const h = mountLoginImport('LoginApiSettings.jsx', { draft, models: [{ id: 'catalog-model' }], errors: {} });
    t.after(h.close);
    assert.equal(h.nodes(h.render()).some(node => node.props['aria-labelledby'] === 'login-api-image-label'), false);
    assert.equal(Object.hasOwn(providerPayload(draft).models[0], 'input'), false);
    let forked = editApiDraft(draft, 'baseUrl', 'https://fork.example/v1');
    assert.deepEqual(providerPayload(forked).models[0].input, input);
    forked = editApiDraft(forked, 'input', input.includes('image') ? ['text'] : ['text', 'image']);
    const restored = editApiDraft(forked, 'baseUrl', provider.baseUrl);
    assert.deepEqual(restored.input, input);
    assert.equal(Object.hasOwn(providerPayload(restored).models[0], 'input'), false);
  }
});

test('model probe errors stay specific without echoing upstream bodies', () => {
  for (const [error, expected] of [
    [{ code: 'invalid_key', upstreamStatus: 401 }, '钥匙不对（HTTP 401），也可以手填模型。'],
    [{ code: 'unreachable' }, '连不上这家服务商，也可以手填模型。'],
    [{ code: 'timeout' }, '读取模型超时了，也可以手填模型。'],
    [{ code: 'model_list_unavailable', upstreamStatus: 404 }, '对面没有提供模型列表（HTTP 404），可以手填模型。'],
    [{ code: 'invalid_model_list', upstreamStatus: 502 }, '对面回的模型列表读不懂（HTTP 502），可以手填模型。'],
    [{ code: 'invalid_model_probe' }, '读取模型的设置不完整，可以手填模型。'],
  ]) assert.equal(modelProbeError(error), expected);
  assert.equal(modelProbeError({ code: 'unknown', message: 'SECRET-UPSTREAM-BODY' }).includes('SECRET-UPSTREAM-BODY'), false);
});
