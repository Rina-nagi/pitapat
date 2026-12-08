export const apiFormats = Object.freeze([
  { id: 'openai-completions', label: 'OpenAI 格式' },
  { id: 'anthropic-messages', label: 'Claude 格式' },
]);

export function apiProviderGroups(providers = []) {
  return {
    account: providers.filter(provider => provider.authTypes?.includes('oauth')),
    anthropic: providers.find(provider => provider.id === 'anthropic') || null,
    custom: providers.filter(provider => provider.custom === true),
    presets: providers.filter(provider => provider.custom !== true && provider.id !== 'anthropic' && provider.authTypes?.includes('api_key')),
  };
}

export function apiProviderStatus(provider = {}) {
  return { stored: provider.credential === 'key', usable: provider.loggedIn === true };
}

export function createApiDraft({ kind, provider = {}, model = {} }) {
  const custom = kind === 'custom';
  const relay = kind === 'relay';
  const input = model.input?.includes('image') ? ['text', 'image'] : ['text'];
  return {
    kind,
    originalKind: kind,
    providerId: kind === 'edit' ? provider.id || '' : '',
    sourceProviderId: ['preset', 'official'].includes(kind) ? provider.id || '' : '',
    originalName: provider.name || '',
    originalBaseUrl: provider.baseUrl || '',
    originalApi: relay ? 'anthropic-messages' : provider.api || 'openai-completions',
    originalModel: model.id || '',
    originalReasoning: model.reasoning === true,
    originalInput: input,
    originalContextWindow: Number.isInteger(model.contextWindow) && model.contextWindow > 0 ? String(model.contextWindow) : '',
    name: custom || relay ? '' : provider.name || '',
    api: relay ? 'anthropic-messages' : provider.api || 'openai-completions',
    baseUrl: provider.baseUrl || '',
    model: model.id || '',
    reasoning: model.reasoning === true,
    input,
    contextWindow: Number.isInteger(model.contextWindow) && model.contextWindow > 0 ? String(model.contextWindow) : '',
    credential: provider.credential ?? null,
    loggedIn: provider.loggedIn === true,
  };
}

export function selectApiModel(draft, model, originalModels) {
  const input = model.trim() === draft.model.trim() ? draft.input : originalModels.find(item => item.id === model.trim())?.input || ['text'];
  return { ...draft, model, input };
}

export function editApiDraft(draft, field, value) {
  if (draft.kind === 'relay' && field === 'api') return draft;
  if (['preset', 'official'].includes(draft.kind) && ['name', 'api'].includes(field)) return draft;
  if (field !== 'baseUrl' || !['preset', 'official', 'fork'].includes(draft.kind)) return { ...draft, [field]: value };
  if (value === draft.originalBaseUrl) return {
    ...draft,
    kind: draft.originalKind,
    name: draft.originalName,
    baseUrl: value,
    api: draft.originalApi,
    model: draft.originalModel,
    reasoning: draft.originalReasoning,
    input: draft.originalInput,
    contextWindow: draft.originalContextWindow,
  };
  return { ...draft, kind: 'fork', providerId: '', name: draft.kind === 'fork' ? draft.name : '', baseUrl: value };
}

function validUrl(value) {
  if (typeof value !== 'string' || value.length > 2000) return false;
  try {
    const parsed = new URL(value);
    return ['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password;
  } catch { return false; }
}

export function validateApiDraft(draft, providers = [], allowedModels = []) {
  const errors = {};
  const name = draft.name?.trim() || '';
  const ownId = draft.providerId || (['preset', 'official'].includes(draft.kind) ? draft.sourceProviderId : '');
  const duplicate = providers.some(provider => provider.id !== ownId && provider.name?.trim().toLocaleLowerCase() === name.toLocaleLowerCase());
  if (!name) errors.name = '请填写服务商名字。';
  else if (name.length > 120) errors.name = '名字不能超过 120 个字。';
  else if (duplicate) errors.name = '这个名字已经有人用了。';
  if (!draft.baseUrl?.trim()) errors.baseUrl = '请填写网址。';
  else if (!validUrl(draft.baseUrl.trim())) errors.baseUrl = '网址只能用 http(s)，不能带用户名或密码。';
  if (draft.kind === 'relay' && draft.api !== 'anthropic-messages') errors.api = 'Claude 中转站只能使用 Claude 格式。';
  else if (!apiFormats.some(format => format.id === draft.api)) errors.api = '请选择接口格式。';
  const model = draft.model?.trim() || '';
  if (['preset', 'official'].includes(draft.kind) && !allowedModels.some(item => item.id === model)) errors.model = '请选择列表里的模型。';
  else if (!model) errors.model = '请填写模型 ID。';
  else if (model.length > 200) errors.model = '模型 ID 不能超过 200 个字。';
  if (draft.contextWindow !== '' && (!/^\d+$/.test(String(draft.contextWindow)) || Number(draft.contextWindow) <= 0)) {
    errors.contextWindow = '上下文长度要填正整数，或者留空。';
  }
  return errors;
}

export function providerPayload(draft) {
  const model = { id: draft.model.trim() };
  if (draft.contextWindow !== '') model.contextWindow = Number(draft.contextWindow);
  if (!['preset', 'official'].includes(draft.kind)) {
    model.reasoning = draft.reasoning;
    model.input = draft.input;
  }
  return { name: draft.name.trim(), baseUrl: draft.baseUrl.trim(), api: draft.api, models: [model] };
}

export function modelProbeError(error = {}) {
  const status = Number.isInteger(error.upstreamStatus) ? `（HTTP ${error.upstreamStatus}）` : '';
  switch (error.code) {
    case 'invalid_key': return `钥匙不对${status}，也可以手填模型。`;
    case 'unreachable': return `连不上这家服务商${status}，也可以手填模型。`;
    case 'timeout': return `读取模型超时了${status}，也可以手填模型。`;
    case 'model_list_unavailable': return `对面没有提供模型列表${status}，可以手填模型。`;
    case 'invalid_model_list': return `对面回的模型列表读不懂${status}，可以手填模型。`;
    case 'invalid_model_probe': return '读取模型的设置不完整，可以手填模型。';
    default: return `没能读取模型${status}，可以手填模型。`;
  }
}
