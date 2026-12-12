export const loginImportScenes = ['login', 'relogin', 'create', 'swap', 'devices', 'side', 'connection', 'accounts', 'claude-empty', 'claude-accounts', 'claude-new', 'providers', 'api-settings', 'api-error', 'api-probe-error', 'launch', 'launch-manual', 'launch-error', 'auth-url', 'auth-code', 'conflict', 'login-error', 'import-window', 'import-source', 'import-file', 'import-conversations', 'import-pages', 'import-radio', 'import-results', 'import-consent', 'import-compressing', 'import-compression-error', 'import-success', 'import-close', 'key', 'provider', 'workspace-error', 'history', 'history-enabled', 'mobile-setup'];
export function loginImportScene(kind, LoginFlow, ImportFlow) {
  const noop = () => {}, record = { connects: 0, disposes: 0, selected: [], closed: 0 };
  const devices = ['sample', 'remote', 'offline'].map((id, i) => ({ id, name: ['样张电脑', '远端电脑', '离线电脑'][i], kind: i ? 'remote' : 'local', state: i === 2 ? 'offline' : 'ready', enabled: true, capabilities: ['login', 'login-custom-providers'] }));
  const models = [{ id: 'sample-model', name: '示例模型' }];
  const providers = [{ id: 'claude', name: 'Claude', installed: true, authTypes: ['oauth'], loggedIn: true }, { id: 'openai', name: 'OpenAI', authTypes: ['oauth', 'api_key'] }, { id: 'anthropic', name: 'Anthropic', authTypes: ['api_key'] }, ...Array.from({ length: 7 }, (_, i) => ({ id: `custom-${i}`, name: i ? `合成服务商${i}` : '用于检查换行的很长很长的服务商名字', api: 'openai-completions', custom: true, authTypes: ['api_key'], credential: 'key', loggedIn: true }))];
  const client = { deviceId: 'sample', device: () => devices[0], revision: () => 1, subscribe: () => noop, api: async () => ({ providers, pi: { available: true } }), bridge: { pickLoginDirectory: async () => ({ path: '/sample/work' }) } };
  const workspaces = [{ id: 'sample', displayName: '合成工作区', windows: kind === 'create' ? [] : ['sample'], ...(['create', 'swap'].includes(kind) ? { lockedMouse: '样鼠' } : {}) }];
  const windows = { sample: { displayName: '样鼠', runner: kind === 'import-consent' ? 'pi' : 'claude', launchReady: true, state: 'idle', model: 'sample-model' } };
  const isImport = kind.startsWith('import-');
  const flow = isImport ? new ImportFlow({ bridge: {}, windows, workspaces, windowId: 'sample' }) : new LoginFlow({ client, transport: {}, workspaces, windows, workspaceId: 'sample', reloginWindowId: kind === 'relogin' ? 'sample' : '' });
  flow.dispose = () => { record.disposes++; flow.disposed = true; }; flow.connect = () => record.connects++;
  if (isImport) flow.loadPage = () => {};
  const prompt = { id: 'sample-prompt', type: 'secret', message: 'Enter key', placeholder: 'sample-key-not-real' };
  if (!isImport) {
    flow.update({ providers, models, pi: { available: kind !== 'connection' }, openingStatus: 'ready', openingProjectWritable: true, openingOptions: { canOpen: { main: { ok: true }, side: { ok: true } }, threads: [{ name: '合成主题', project: 'sample-project' }], sideWindows: [], recentProject: 'sample-project' }, openingProjects: [{ id: 'sample-project', name: '合成项目' }], windowKind: kind === 'side' ? 'side' : 'main', topicMode: 'new', topicChoice: '', topicProject: 'sample-project' });
    if (kind === 'relogin') flow.update({ prompt, busy: true });
    if (kind === 'connection') flow.update({ step: 1, connectionMethod: 'account' });
    if (kind === 'accounts') flow.update({ step: 2, connectionMethod: 'account' });
    if (kind.startsWith('claude-')) {
      flow.mergeProvider({ id: 'claude', accounts: kind === 'claude-empty' ? [] : [{ id: 'sample-one', name: 'sample-one@example.test', loggedIn: true }, { id: 'sample-two', name: '合成组织 · 未登录', loggedIn: false }] });
      flow.update({ step: 2, connectionMethod: 'account', provider: 'claude', authType: 'oauth', claudeAccountId: kind === 'claude-new' ? 'new' : '' });
    }
    if (kind === 'providers' || kind.startsWith('api-')) flow.update({ step: 2, connectionMethod: 'api', apiView: kind === 'providers' ? 'providers' : 'settings', apiModels: models, apiDraft: { kind: 'custom', name: '合成服务商', api: 'openai-completions', baseUrl: 'https://example.test/v1', model: 'sample-model', input: ['text'], contextWindow: '', credential: null }, apiErrors: kind === 'api-error' ? { baseUrl: '请填写网址。' } : {}, apiProbeError: kind === 'api-probe-error' ? '读不到模型，请检查网址。' : '' });
    if (kind.startsWith('launch') || kind.startsWith('auth-')) flow.update({ step: 3, connectionMethod: 'account', provider: 'openai', authType: 'oauth', model: kind === 'launch' ? 'sample-model' : '', modelOverride: kind === 'launch-manual' ? 'manual-model' : '', extraArgs: kind === 'launch-error' ? '"unfinished' : '' });
    if (kind.startsWith('auth-')) flow.update({ busy: true, notification: kind === 'auth-code' ? { type: 'device_code', userCode: 'SAMPLE-1234', verificationUri: 'https://example.test/device' } : { type: 'auth_url', url: 'https://example.test/auth', instructions: '请在浏览器中继续登录。' } });
    if (kind === 'conflict') flow.update({ conflictId: 'sample-conflict' });
    if (kind === 'login-error') flow.update({ error: '合成的登录失败，请重试。' });
  } else {
    const steps = { 'import-window': 0, 'import-source': 1, 'import-file': 2, 'import-conversations': 3, 'import-pages': 3, 'import-radio': 3 };
    const sampleLabel = new URLSearchParams(location.search).get('sampleLabel');
    const item = { uuid: 'item', sessionId: 'item', title: '用于检查换行的很长的合成会话标题'.repeat(3), updatedAt: '2026-10-26T16:00:00Z', messageCount: 30, sizeBytes: 2048 };
    const paged = kind === 'import-pages';
    const rows = paged ? Array.from({ length: 20 }, (_, i) => ({ ...item, uuid: `page-${i + 1}`, sessionId: `page-${i + 1}`, title: `合成会话 ${String(i + 1).padStart(2, '0')} 用于翻到第二页`, messageCount: 6, sizeBytes: 1200 })) : kind === 'import-radio' ? [item, { ...item, uuid: 'second', sessionId: 'second', title: '另一条合成会话' }] : [item];
    flow.patch({ step: steps[kind] ?? 4, filename: 'conversations.json', filePaths: ['/sample/conversations.json'], source: kind === 'import-radio' || paged ? 'claude-code' : 'web', items: rows, selected: paged ? [] : kind === 'import-radio' ? ['item', 'second'] : ['item'], total: paged ? (sampleLabel === 'after' ? null : 60) : 6, offset: paged ? 20 : 1, nextCursor: 'more', skippedFiles: paged ? 0 : 2, plans: paged ? {} : { item: { fits: true } }, results: paged ? [] : [{ id: 'item', title: '合成会话', kind: kind === 'import-success' ? 'success' : 'compression', text: kind === 'import-success' ? '导入成功。' : '等待压缩。' }] });
    if (['import-consent', 'import-compressing', 'import-compression-error', 'import-close'].includes(kind)) flow.patch({ busy: 'importing', compression: { id: 'item', phase: kind === 'import-consent' ? 'consent' : 'running', consent: false, compressCount: 20, keepCount: 10, compressCalls: 3, chunk: 1, completed: 0, totalChunks: 3, error: kind === 'import-compression-error' ? '合成的压缩失败。' : '' } });
    if (kind === 'import-success') flow.patch({ sessions: { current: 'item', currentTitle: '合成会话', total: 1, sessions: [{ sessionId: 'item', title: '合成会话' }], nextCursor: null } });
  }
  return { flow, record, isImport, props: { client, devices, deviceClient: () => client, windows, workspaces, skipDevice: kind !== 'devices', onSelectDevice: id => record.selected.push(id), onOpenWindow: noop } };
}
