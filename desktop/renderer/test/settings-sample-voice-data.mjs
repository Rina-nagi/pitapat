const scene = new URLSearchParams(location.search).get('scene') ?? '';
const part = scene.startsWith('voice-') ? scene.slice('voice-'.length) : '';
const MB = 1e6, TOTAL = 240193589;
const list = pairs => pairs.map(([id, name]) => ({ id, name }));
const PROVIDERS = [
  { id: 'elevenlabs', name: 'ElevenLabs', canTranscribe: true, canSpeak: true, catalog: {
    stt: { default: 'scribe_v3', options: list([['scribe_v3', 'Scribe v3'], ['scribe_v2', 'Scribe v2']]) },
    tts: { default: 'eleven_flash_v2_5', options: list([['eleven_flash_v2_5', 'Eleven Flash v2.5'], ['eleven_multilingual_v2', 'Eleven Multilingual v2']]) } } },
  { id: 'minimax', name: 'MiniMax', canTranscribe: true, canSpeak: true, regions: [{ id: 'cn', name: '国内版' }, { id: 'intl', name: '国际版' }], catalog: {
    stt: { default: 'asr-1.0', options: list([['asr-1.0', 'ASR 1.0']]) },
    tts: { default: 'speech-2.8-turbo', options: list([['speech-2.8-turbo', 'Speech-2.8 Turbo'], ['speech-2.8-hd', 'Speech-2.8 HD'], ['speech-2.6-turbo', 'Speech-2.6 Turbo'],
      ['speech-2.6-hd', 'Speech-2.6 HD'], ['speech-02-turbo', 'Speech-02 Turbo'], ['speech-02-hd', 'Speech-02 HD'], ['speech-01-turbo', 'Speech-01 Turbo'], ['speech-01-hd', 'Speech-01 HD']]) } } },
];
const KEY_FAILURES = {
  'keyfail-unauthorized': ['key_unauthorized', 'key 不对，没有保存。'],
  'keyfail-upstream': ['key_upstream', 'ElevenLabs 没调通，没有保存。'],
  'keyfail-timeout': ['key_timeout', 'ElevenLabs 超时了，没有保存。'],
  'keyfail-unreachable': ['key_unreachable', '连不上 ElevenLabs，没有保存。'],
};
const model = patch => ({ state: 'missing', downloaded: 0, total: TOTAL, bytesPerSecond: 0, error: null, ...patch });
const elevenlabsBoth = { stt: 'elevenlabs', tts: 'elevenlabs', keys: { elevenlabs: true } };
const START = {
  saved: elevenlabsBoth, pick: elevenlabsBoth, pickfail: elevenlabsBoth, replace: elevenlabsBoth, delete: elevenlabsBoth, deleted: elevenlabsBoth, focus: elevenlabsBoth,
  'landing-stt': elevenlabsBoth, 'landing-tts': elevenlabsBoth,
  'minimax-cn': { tts: 'minimax', keys: { 'minimax/cn': true } },
  'minimax-intl': { tts: 'minimax', keys: { 'minimax/cn': true } },
  downloading: { keys: { elevenlabs: true }, model: model({ state: 'downloading', downloaded: 96.4 * MB, bytesPerSecond: 4.2 * MB }) },
  ready: { keys: { elevenlabs: true }, model: model({ state: 'ready', downloaded: TOTAL }) },
  'modelfail-network': { model: model({ state: 'broken', downloaded: 96.4 * MB, error: '几个模型源都没连上，或下回来的文件对不上。' }) },
  'modelfail-disk': { model: model({ state: 'broken', downloaded: 96.4 * MB, error: '模型没写进本机磁盘，看看剩余空间和目录权限。' }) },
  partial: { model: model({ downloaded: 96.4 * MB }) },
  badfile: { error: '语音设置文件读不了或权限不对，已按没配置处理。' },
  narrow: { model: model({ state: 'downloading', downloaded: 96.4 * MB, bytesPerSecond: 4.2 * MB }) },
}[part] ?? {};
const state = { stt: 'local', tts: 'elevenlabs', keys: {}, regions: { minimax: 'cn' }, picks: {}, model: model(), error: null, ...START, keys: { ...START.keys } };
const never = () => new Promise(() => {});
const failure = (status, code, message) => Object.assign(new Error(message), { status, code });
const slot = (provider, region = state.regions[provider.id]) => provider.regions ? `${provider.id}/${region}` : provider.id;

function snapshot() {
  return {
    stt: state.stt, tts: state.tts, error: state.error, models: { ...state.model },
    providers: PROVIDERS.map(({ regions, catalog, ...provider }) => ({ ...provider, hasKey: !!state.keys[slot({ ...provider, regions })],
      catalog: Object.fromEntries(Object.entries(catalog).map(([kind, { default: fallback, options }]) => [kind, { options, current: state.picks[provider.id]?.[kind] ?? fallback }])),
      ...(regions ? { region: state.regions[provider.id], regions: regions.map(region => ({ ...region, hasKey: !!state.keys[slot({ ...provider, regions }, region.id)] })) } : {}) })),
  };
}

function provider(route) {
  const match = route.match(/^\/api\/voice\/providers\/([^/?]+)(\/key)?/);
  return { target: PROVIDERS.find(item => item.id === decodeURIComponent(match[1])), key: !!match[2] };
}

function saveKey(target, body) {
  if (KEY_FAILURES[part]) throw failure(422, ...KEY_FAILURES[part]);
  if (part === 'saving') return never();
  const region = body.region ?? state.regions[target.id];
  state.keys[slot(target, region)] = true;
  if (target.regions) state.regions[target.id] = region;
  return snapshot();
}

function deleteKey(target, route) {
  delete state.keys[slot(target, new URL(route, 'http://sample').searchParams.get('region') ?? undefined)];
  const changed = state.stt === target.id ? ['stt'] : [];
  if (changed.length) state.stt = 'local';
  return { ...snapshot(), changed };
}

export function voiceApi(route, options = {}) {
  const method = options.method || 'GET';
  if (route === '/api/voice/settings' && method === 'GET') {
    if (part === 'reading') return never();
    if (part === 'unread') throw failure(503, 'unavailable', '连不上后台。');
    return snapshot();
  }
  if (route === '/api/voice/settings' && method === 'PUT') {
    for (const kind of ['stt', 'tts']) if (options.body[kind] !== undefined) state[kind] = options.body[kind];
    return snapshot();
  }
  if (route === '/api/voice/models') return { ...state.model };
  if (route === '/api/voice/models/download') { state.model = model({ ...state.model, state: 'downloading', error: null }); return { ...state.model }; }
  const { target, key } = provider(route);
  if (key && method === 'PUT') return saveKey(target, options.body);
  if (key && method === 'DELETE') return deleteKey(target, route);
  const { region, sttModel, ttsModel } = options.body;
  if (part === 'pickfail') throw failure(400, 'voice_model_unknown', `${target.name} 没有这个转文字模型。`);
  if (region !== undefined) {
    if (!state.keys[slot(target, region)]) throw failure(400, 'no_key', `${target.name} 这个地区还没填 key。`);
    state.regions[target.id] = region;
  }
  for (const [kind, id] of [['stt', sttModel], ['tts', ttsModel]]) if (id !== undefined) state.picks[target.id] = { ...state.picks[target.id], [kind]: id };
  return snapshot();
}
