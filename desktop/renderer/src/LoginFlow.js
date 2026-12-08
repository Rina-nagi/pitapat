import { loginCopy, loginErrorText, loginText, providerLoggedIn, acpProviderNames, providerModelsErrorText } from './login-text.js';
import { createLoginTransport, loginReady } from './loginTransport.js';
import { effortLevels, formatArgs, launchOptions, launchPreview, providerRunner, providerUsesPoints } from '../../../kit/launch-options.mjs';
import LoginApiFlow, { apiFlowDefaults } from './LoginApiFlow.js';
import LoginWindowOpening, { openingDefaults } from './LoginWindowOpening.js';
import { wakeFilesError } from './wakeFiles.js';
import canChooseLoginCarry from './canChooseLoginCarry.js';
import { defaultHandoffMode } from './handoffModes.js';
import { windowInWorkspace, windowWorkspace } from './sideWindows.js';
export const providerNames = Object.freeze({ claude: 'Claude', ...acpProviderNames(), 'openai-codex': 'Codex（旧登录）', openai: 'OpenAI', 'kimi-coding': 'Kimi' });
const defaults = workspace => ({ compactKind: defaultHandoffMode(workspace), carryMode: 'handoff', workDir: '', permissions: 'ask', extraArgs: '', modelOverride: '', effort: '', wakeItems: [], wakeError: '', workspaceModel: false, allowWorkspaceApi: false, allowPoints: false });
export default class LoginFlow {
  constructor({ client, transport = createLoginTransport(client), workspaces, sides = [], windows = {}, workspaceId = '', windowId = '', reloginWindowId = '', onCompleted = () => {}, onDisconnected = () => {}, onRemoved = () => {}, onClosed = () => {}, onWarning = () => {}, onResumeSideWindow }) {
    this.client = client;
    this.transport = transport;
    this.onCompleted = onCompleted;
    this.onDisconnected = onDisconnected;
    this.onRemoved = onRemoved;
    this.onClosed = onClosed;
    this.onWarning = onWarning;
    this.attempt = 0;
    this.eventVersion = 0;
    this.openedLinks = new Set();
    this.loginId = null;
    this.closeRequested = false;
    this.cancelRequested = false;
    this.cancelFlight = null;
    this.listeners = new Set();
    this.version = 0;
    this.directoryVersion = 0;
    this.disposed = false;
    this.running = null;
    this.providersLoaded = false;
    this.providerLoad = null;
    this.loginPurpose = '';
    this.pendingSecret = null;
    this.reloginWindowId = reloginWindowId;
    this.state = { ...defaults(workspaces.find(item => item.id === workspaceId)), ...apiFlowDefaults(), ...openingDefaults(), workspaces, sides, windows, windowId: '', displayName: '', claudeAccountId: '', claudeInherit: false, step: 0, workspaceId, pickingDirectory: false, disconnected: false, starting: false, conflictId: null, linkError: '', installUrl: '', providers: [], provider: '', models: [], model: '', authType: '', loading: false, busy: false, cancelling: false, error: '', notification: null, notice: null, prompt: null };
    this.api = new LoginApiFlow(this);
    this.opening = new LoginWindowOpening(this, onResumeSideWindow);
    if (reloginWindowId) {
      this.update({ windowId: windows[reloginWindowId] ? reloginWindowId : '', workspaceId: windowWorkspace(workspaces, sides, reloginWindowId)?.id || '', step: 3, error: windows[reloginWindowId] ? '' : '这个窗口已移走，不能重新登录。' });
    } else if (windowId) {
      this.chooseWindow(windowId);
      if (this.state.windowId) this.update({ step: 1 });
      else this.update({ workspaceId: '', error: '这个窗口已移走，请重新选择。' });
    }
  }
  snapshot = () => this.state;
  subscribe = callback => { this.listeners.add(callback); return () => this.listeners.delete(callback); };
  update(patch) {
    if (this.disposed) return;
    this.state = { ...this.state, ...patch };
    this.listeners.forEach(callback => callback());
  }
  async connect() {
    this.unsubscribe = this.transport.subscribe(event => this.event(event), state => {
      if (state !== 'connected') this.update({ disconnected: true });
    });
    this.unsubscribeDevice = this.client.subscribe(() => this.deviceChanged());
    if (!loginReady(this.client.device())) { this.deviceChanged(); return; }
    if (this.reloginWindowId) { void this.startRelogin(); return; }
    if (this.lockedCreate()) return;
    await Promise.all([this.loadProviders(), this.opening.load()]);
  }
  async loadProviders(force = false) {
    if (force) this.providersLoaded = false;
    if (this.providersLoaded || this.providerLoad) return this.providerLoad;
    this.update({ loading: true });
    const revision = this.client.revision();
    const pending = (async () => {
      try {
        const { providers, pi } = await this.transport.providers();
        if (revision !== this.client.revision()) return;
        this.providersLoaded = true;
        this.update({ pi, providers: [...Object.entries(providerNames).flatMap(([id, name]) => { const item = providers.find(p => p.id === id); return item ? [{ ...item, name }] : []; }), ...providers.filter(item => !providerNames[item.id])] });
      } catch { if (revision === this.client.revision()) this.update({ error: loginCopy.providersFailed }); }
      finally {
        if (this.providerLoad === pending) { this.providerLoad = null; this.update({ loading: false }); }
      }
    })();
    this.providerLoad = pending;
    return pending;
  }
  setWorkspaces(workspaces, sides = this.state.sides) {
    if (this.reloginWindowId) { this.update({ workspaces, sides }); return; }
    const skippedProviders = this.lockedCreate();
    const selected = workspaces.some(workspace => workspace.id === this.state.workspaceId)
      ? this.state.workspaceId : '';
    const windowId = windowInWorkspace(workspaces, sides, this.state.windowId, selected) ? this.state.windowId : '';
    // A removed replacement target must never silently turn into a new window.
    const targetRemoved = this.state.windowId && !windowId && !this.state.busy;
    if (targetRemoved) this.api.invalidate();
    if (selected !== this.state.workspaceId || targetRemoved) this.opening.reset();
    this.update({ workspaces, sides, workspaceId: selected, ...(targetRemoved ? { ...apiFlowDefaults(), workspaceId: '', windowId: '', step: 0, loading: false, error: '这个窗口已移走，请重新选择。' } : {}) });
    if (skippedProviders && this.workspace() && !this.lockedCreate()) void this.loadProviders();
  }
  chooseWorkspace(workspaceId) {
    if (!this.state.busy && !this.state.resuming && this.state.workspaces.some(workspace => workspace.id === workspaceId)) {
      this.directoryVersion++;
      this.api.reset();
      this.opening.reset();
      this.update({ ...defaults(this.state.workspaces.find(workspace => workspace.id === workspaceId)), model: '', workspaceId, windowId: '', displayName: '', provider: '', claudeAccountId: '', authType: '', error: '' });
      if (!this.lockedCreate()) void this.loadProviders();
      return this.opening.load();
    }
  }
  setWindows(windows) {
    if (this.reloginWindowId) {
      this.update({ windows, windowId: windows[this.reloginWindowId] ? this.reloginWindowId : '', error: windows[this.reloginWindowId] ? this.state.error : '这个窗口已移走，不能重新登录。' });
      return;
    }
    const id = this.state.windowId;
    const hydrate = id && this.state.windows[id]?.launchReady === false && windows[id]?.launchReady === true;
    this.update({ windows });
    if (hydrate && !this.state.busy) this.chooseWindow(id);
  }
  chooseWindow(windowId) {
    if (this.state.busy || this.state.resuming) return;
    if (!windowId || (windowInWorkspace(this.state.workspaces, this.state.sides, windowId, this.state.workspaceId) && this.state.windows[windowId])) {
      this.directoryVersion++;
      const saved = this.state.windows[windowId];
      this.update({ ...defaults(this.workspace()), model: '', ...(saved ? { workDir: saved.workDirOverride || '', permissions: saved.permissions || 'ask', extraArgs: Array.isArray(saved.extraArgs) ? formatArgs(saved.extraArgs) : saved.extraArgs || '', modelOverride: saved.model || '', effort: saved.effort || '' } : {}), windowId, error: '' });
      if (windowId) this.opening.reset();
      else return this.opening.load();
    }
  }
  setDisplayName(displayName) { if (!this.state.busy) this.update({ displayName }); }
  workspace() { return this.state.workspaces.find(workspace => workspace.id === this.state.workspaceId); }
  lockedMouse() { return this.workspace()?.lockedMouse || ''; }
  lockedWindowId() {
    const workspace = this.workspace();
    return workspace?.lockedMouse && workspace.windows.length === 1 ? workspace.windows[0] : '';
  }
  lockedCreate() { return !!this.lockedMouse() && !this.lockedWindowId(); }
  validTarget() { return !!this.workspace() && (!this.state.windowId || (windowInWorkspace(this.state.workspaces, this.state.sides, this.state.windowId, this.state.workspaceId) && !!this.state.windows[this.state.windowId])); }
  provider() { return this.state.providers.find(p => p.id === this.state.provider); }
  apiAvailable() { return this.client.device()?.capabilities?.includes('login-custom-providers') === true && this.state.pi?.available !== false; }
  defaultModel() {
    const brain = this.workspace()?.brain;
    if (!brain) return { reason: '这个工作区还没设默认模型（可以让主 agent 替你设）' };
    if (typeof brain !== 'object' || Array.isArray(brain) || Object.keys(brain).some(key => !['runner', 'provider', 'model', 'account', 'effort', 'permissions'].includes(key))
      || !['claude', 'pi', 'acp'].includes(brain.runner) || typeof brain.provider !== 'string' || !brain.provider.trim()
      || ((!providerUsesPoints(brain.provider) || (brain.model !== undefined && brain.model !== '')) && (typeof brain.model !== 'string' || !brain.model.trim()))
      || brain.runner !== providerRunner(brain.provider) || (brain.runner !== 'claude' && brain.account !== undefined)
      || (brain.account !== undefined && (typeof brain.account !== 'string' || !brain.account.trim()))
      || (brain.permissions !== undefined && !['ask', 'never'].includes(brain.permissions))
      || (brain.effort !== undefined && !effortLevels(brain.provider).includes(brain.effort))) return { reason: '默认模型的设置读不懂' };
    const provider = this.state.providers.find(item => item.id === brain.provider), name = provider?.name || brain.provider;
    const loggedIn = brain.runner === 'claude' && brain.account ? provider?.accounts?.some(account => account.id === brain.account && account.loggedIn) : provider?.loggedIn;
    if (!loggedIn || provider?.installed === false) return { reason: `${name} 在这台设备上没登录` };
    const points = providerUsesPoints(brain.provider);
    const metered = points || (brain.runner === 'pi' && provider.credential !== 'oauth');
    const authType = points ? 'oauth' : metered ? 'api_key' : 'oauth';
    if (!provider.authTypes?.includes(authType)) return { reason: '默认模型的设置读不懂' };
    return { brain, provider, metered, points, authType, label: `用工作区默认模型（${name} · ${brain.model || 'auto'}）` };
  }
  chooseDefaultModel(selected) {
    if (this.state.busy || this.state.windowId || this.lockedMouse() || this.reloginWindowId) return;
    if (selected && this.defaultModel().reason) return;
    this.update({ workspaceModel: selected, allowWorkspaceApi: false, error: '' });
  }
  setWakeItems(wakeItems) { if (!this.state.busy) this.update({ wakeItems, wakeError: '' }); }
  mergeProvider(provider) {
    if (!provider?.id) return;
    const providers = this.state.providers.some(item => item.id === provider.id)
      ? this.state.providers.map(item => item.id === provider.id ? { ...item, ...provider } : item) : [...this.state.providers, provider];
    this.update({ providers });
  }
  chooseConnection(connectionMethod) {
    if (this.state.busy || !['account', 'api'].includes(connectionMethod) || (connectionMethod === 'api' && !this.apiAvailable())) return;
    this.version++;
    this.api.reset();
    this.update({ connectionMethod, provider: '', claudeAccountId: '', authType: '', model: '', models: [], error: '' });
  }
  chooseProvider(provider, authType = '') {
    if (this.state.busy) return;
    this.version++;
    const item = this.state.providers.find(p => p.id === provider);
    const effort = !this.state.effort || effortLevels(provider).includes(this.state.effort) ? this.state.effort : '';
    this.update({ provider, claudeAccountId: '', effort, model: '', models: [], allowPoints: false, ...(providerUsesPoints(provider) ? { effort: '', extraArgs: '', modelOverride: '', wakeItems: [] } : {}), authType: authType || item?.authTypes?.[0] || '', error: '', loading: false });
  }
  chooseAccountProvider(provider) { const item = this.state.providers.find(p => p.id === provider); if (item?.authTypes?.includes('oauth')) this.chooseProvider(provider, 'oauth'); }
  chooseClaudeAccount(claudeAccountId) {
    const provider = this.provider();
    if (this.state.busy || this.state.connectionMethod !== 'account' || provider?.id !== 'claude' || !Array.isArray(provider.accounts)) return;
    if (claudeAccountId === '' || claudeAccountId === 'new' || provider.accounts.some(account => account.id === claudeAccountId)) this.update({ claudeAccountId, claudeInherit: claudeAccountId === 'new' });
  }
  accountLoggedIn() {
    const provider = this.provider();
    if (provider?.id === 'claude' && this.state.claudeAccountId) return this.state.claudeAccountId !== 'new' && provider.accounts?.find(account => account.id === this.state.claudeAccountId)?.loggedIn === true;
    return providerLoggedIn(provider, this.state.authType);
  }
  completeApiConnection(provider, model) {
    if (!provider?.id || !model) return;
    this.update({ connectionMethod: 'api', provider: provider.id, authType: 'api_key', model, models: [{ id: model, name: model }], modelOverride: '', step: 3, busy: false, starting: false, cancelling: false, prompt: null, notification: null, notice: null, error: '' });
  }
  beginApiKey(provider, model, key) {
    this.update({ provider: provider.id, authType: 'api_key', model, models: [{ id: model, name: model }] });
    this.loginPurpose = 'api-key'; this.pendingSecret = key;
    this.run({ provider: provider.id, authType: 'api_key', keyOnly: true });
  }
  setLaunch(field, value) {
    if (this.state.busy || !Object.hasOwn(defaults(), field)) return;
    if (field === 'modelOverride' && this.state.model) return;
    if (field === 'workDir') this.directoryVersion++;
    this.update({ [field]: value });
  }
  launchInput() { return providerUsesPoints(this.state.provider) ? { workDir: this.state.workDir, permissions: this.state.permissions } : { workDir: this.state.workDir, permissions: this.state.permissions, extraArgs: this.state.extraArgs, model: this.state.workspaceModel ? this.state.model : this.state.modelOverride, effort: this.state.effort }; }
  launchError() { try { if (this.state.effort && !effortLevels(this.state.provider).includes(this.state.effort)) return '请选择当前服务商支持的推理档位。'; launchOptions(this.launchInput()); return ''; } catch (error) { return loginText(error.message); } }
  preview() { try { return launchPreview({ ...this.launchInput(), provider: this.state.provider, selectedModel: this.state.model }); } catch { return ''; } }
  chooseModel(model) {
    if (!this.state.busy && !this.state.modelOverride.trim() && (!model || this.state.models.some(item => item.id === model))) this.update({ model });
  }
  validModel() { return !(this.state.model && this.state.modelOverride.trim()) && (!this.state.model || this.state.models.some(item => item.id === this.state.model)); }
  async pickDirectory() {
    if (this.state.busy || this.state.pickingDirectory || this.client.device()?.kind !== 'local' || !this.client.bridge?.pickLoginDirectory) return;
    const version = this.directoryVersion;
    this.update({ pickingDirectory: true, error: '' });
    try {
      const selected = await this.client.bridge.pickLoginDirectory(this.state.workDir || this.workspace()?.workDir || '');
      if (!this.disposed && version === this.directoryVersion && !this.state.busy && selected) this.setLaunch('workDir', selected);
    } catch { if (version === this.directoryVersion) this.update({ error: '无法打开文件夹选择器，请重试或直接填写路径。' }); }
    finally { this.update({ pickingDirectory: false }); }
  }
  chooseAuth(authType) { if (!this.state.busy) this.update({ authType }); }
  canNext() {
    const s = this.state, provider = this.provider();
    if (s.busy || s.resuming || s.pickingDirectory || !loginReady(this.client.device()) || s.conflictId) return false;
    if (this.opening.problem()) return false;
    if (s.step === 0 && this.lockedCreate()) return this.validTarget();
    if (s.loading || (s.windowId && s.windows[s.windowId]?.launchReady === false)) return false;
    if (s.step === 0 && this.lockedMouse()) {
      const id = this.lockedWindowId();
      return !!id && !!s.windows[id] && s.windows[id].launchReady !== false;
    }
    if (s.step === 0) return this.validTarget() && (!s.windowId || s.windows[s.windowId]?.launchReady !== false);
    if (s.step === 1 && s.workspaceModel) { const choice = this.defaultModel(); return !choice.reason && (!choice.metered || s.allowWorkspaceApi); }
    if (s.step === 1) return s.connectionMethod === 'account' || (s.connectionMethod === 'api' && this.apiAvailable());
    if (s.step === 2) return s.connectionMethod === 'account' && !!provider && provider.installed !== false && s.authType === 'oauth' && (!providerUsesPoints(s.provider) || provider.loggedIn === true);
    if (s.workspaceModel && (this.defaultModel().reason || (this.defaultModel().metered && !s.allowWorkspaceApi))) return false;
    if (providerUsesPoints(s.provider) && (!provider?.loggedIn || (!s.workspaceModel && !s.allowPoints))) return false;
    return !this.launchError() && !!provider && provider.authTypes.includes(s.authType) && this.validTarget() && this.validModel();
  }
  async next() {
    if (!this.canNext()) return;
    const s = this.state;
    if (s.step === 0 && this.lockedCreate()) return this.run({ workspaceId: s.workspaceId });
    if (s.step === 0) {
      if (this.opening.existing()) return this.opening.goToExisting();
      const lockedWindowId = this.lockedWindowId();
      if (lockedWindowId) this.chooseWindow(lockedWindowId);
      return this.update({ step: 1, workspaceModel: !this.state.windowId && !this.lockedMouse() && !this.defaultModel().reason, allowWorkspaceApi: false, error: '' });
    }
    if (s.step === 1 && s.workspaceModel) {
      const { brain, authType, metered, points } = this.defaultModel();
      return this.update({ step: 3, provider: brain.provider, authType, connectionMethod: metered && !points ? 'api' : 'account', claudeAccountId: brain.account || '',
        model: brain.model || '', models: brain.model ? [{ id: brain.model, name: brain.model }] : [], modelOverride: '', permissions: brain.permissions || this.state.windows[this.state.openingOptions?.mainWindow]?.permissions || 'ask', effort: brain.effort || '', error: '' });
    }
    if (s.step === 1) return this.update({ step: 2, error: '' });
    if (s.step === 2) {
      if (s.provider === 'claude') return this.update({ step: 3, error: '' });
      const version = ++this.version;
      this.update({ loading: true, error: '' });
      try {
        const models = await this.transport.models(s.provider);
        if (version !== this.version) return;
        this.update({ models, step: 3, error: '' });
      } catch (error) { if (version === this.version) this.update({ error: providerModelsErrorText(s.provider, error) }); }
      finally { if (version === this.version) this.update({ loading: false }); }
      return;
    }
    return this.start();
  }
  back() {
    if (this.state.busy) return;
    if (this.state.step === 2 && this.state.connectionMethod === 'api' && this.state.apiView === 'settings') return this.api.backToProviders();
    this.version++;
    this.api.invalidate();
    const step = this.state.workspaceModel && this.state.step === 3 ? 1 : Math.max(0, this.state.step - 1);
    this.update({ step, carryMode: defaults().carryMode, claudeAccountId: '', claudeInherit: false, ...(step === 1 ? { provider: '', authType: '', model: '', models: [], ...apiFlowDefaults() } : {}), loading: false, error: '', prompt: null, notification: null, notice: null });
  }
  deviceChanged() {
    if (this.disposed) return;
    if (!this.client.device()) { this.onRemoved(); this.dispose(); return; }
    if (loginReady(this.client.device())) {
      this.opening.invalidateRead();
      if (this.loginId) void this.syncState();
      else if (this.reloginWindowId) void this.startRelogin();
      return;
    }
    this.version++; this.directoryVersion++; this.api.invalidate();
    if (this.loginId) { this.update({ disconnected: true }); return; }
    this.opening.reset();
    this.attempt++;
    this.providersLoaded = false; this.providerLoad = null;
    if (this.reloginWindowId) this.update({ loading: false, busy: false, starting: false, cancelling: false, disconnected: true, error: loginCopy.deviceLost, prompt: null, notification: null, notice: null });
    else this.update({ ...defaults(), ...apiFlowDefaults(), loading: false, busy: false, starting: false, cancelling: false, disconnected: true, step: 0, workspaceId: '', windowId: '', provider: '', claudeAccountId: '', models: [], error: loginCopy.deviceLost, prompt: null, notification: null, notice: null });
    this.onDisconnected();
  }
  async openLink(url) {
    const id = this.loginId, attempt = this.attempt;
    try {
      const result = this.client.device()?.kind === 'local'
        ? await this.client.bridge.openDeviceLoginLink(this.client.deviceId, url)
        : await this.client.bridge.openDeviceLoginLink(url);
      if (result?.ok !== true) throw new Error('Login link was not opened');
      if (id === this.loginId && attempt === this.attempt) this.update({ linkError: '' });
    } catch {
      if (id === this.loginId && attempt === this.attempt && this.state.loginPhase !== 'switching') this.update({ linkError: loginCopy.linkFailed });
    }
  }
  notification(notification) {
    const actionable = ['auth_url', 'device_code'].includes(notification.type);
    this.update(actionable ? { notification } : { notice: notification });
    if (notification.type === 'auth_url' && !this.state.cancelling && !this.openedLinks.has(notification.url)) {
      this.openedLinks.add(notification.url);
      void this.openLink(notification.url);
    }
  }
  async syncState() {
    const id = this.loginId, attempt = this.attempt;
    while (!this.disposed && id && id === this.loginId && attempt === this.attempt && loginReady(this.client.device())) {
      const revision = this.eventVersion;
      try {
        const snapshot = await this.transport.state();
        if (this.disposed || id !== this.loginId || attempt !== this.attempt) return;
        if (revision !== this.eventVersion) continue;
        this.event({ type: 'login_state', ...snapshot });
      } catch { if (id === this.loginId && attempt === this.attempt) this.update({ disconnected: true }); }
      return;
    }
  }
  receivePrompt(prompt, promptId) {
    const value = { ...prompt, id: promptId };
    this.update({ prompt: value });
    if (this.loginPurpose === 'api-key' && prompt.type === 'secret' && this.pendingSecret !== null) {
      const secret = this.pendingSecret; this.pendingSecret = null;
      void this.respond(promptId, secret);
    }
  }
  event(event) {
    if (this.disposed) return;
    this.eventVersion++;
    if (event.type === 'login_state') {
      this.update({ disconnected: false });
      if (!this.loginId) return;
      if (event.active?.loginId === this.loginId) {
        this.update({ prompt: null, notification: null, notice: null, linkError: event.active.phase === 'switching' ? '' : this.state.linkError, loginPhase: event.active.phase });
        for (const notification of event.active.notifications || []) this.notification(notification);
        const prompt = event.active.prompts?.at(-1);
        if (prompt && !this.state.cancelling) this.receivePrompt(prompt.prompt, prompt.promptId);
        if (this.cancelRequested) void this.performCancel();
      } else if (event.last?.loginId === this.loginId) this.event(event.last);
      else {
        const apiKey = this.loginPurpose === 'api-key';
        this.loginId = null; this.cancelRequested = false; this.loginPurpose = ''; this.pendingSecret = null;
        this.update({ busy: false, starting: false, cancelling: false, apiSaving: apiKey ? false : this.state.apiSaving, prompt: null, notification: null, notice: null, installUrl: '',
          step: apiKey ? 2 : this.lockedCreate() ? 0 : 3, error: loginCopy.lost,
        });
        if (this.closeRequested) this.onClosed();
      }
      return;
    }
    if (!this.loginId || event.loginId !== this.loginId) return;
    this.update({ disconnected: false });
    if (event.type === 'login_notification' && !this.state.cancelling) this.notification(event.notification);
    if (event.type === 'login_prompt' && !this.state.cancelling) this.receivePrompt(event.prompt, event.promptId);
    if (event.type === 'login_prompt_closed' && event.promptId === this.state.prompt?.id) this.update({ prompt: null });
    if (!['login_completed', 'login_cancelled', 'login_error'].includes(event.type)) return;
    this.loginId = null;
    this.cancelRequested = false;
    this.update({ busy: false, starting: false, cancelling: false, loginPhase: '', prompt: null, notification: null, notice: null, installUrl: event.installUrl || '',
      step: this.lockedCreate() ? 0 : 3,
      error: event.type === 'login_error' ? loginErrorText(event) : event.type === 'login_cancelled' ? [loginCopy.cancelled, event.inheritWarning].filter(Boolean).join('。') : '',
    });
    const purpose = this.loginPurpose;
    if (event.type === 'login_completed' && this.state.provider === 'claude' && purpose === 'window') void this.loadProviders(true);
    this.loginPurpose = ''; this.pendingSecret = null;
    if (purpose === 'api-key') {
      this.api.terminal(event);
      if (event.type !== 'login_completed' && this.closeRequested) this.onClosed();
    } else if (event.type === 'login_completed' && event.queued) {
      this.onWarning([event.inheritWarning, loginCopy.windowQueued].filter(Boolean).join('。'));
      this.onClosed();
    } else if (event.type === 'login_completed') (event.inheritWarning && this.onWarning(event.inheritWarning), this.onCompleted(event.windowId || this.reloginWindowId));
    else if (this.closeRequested) this.onClosed();
  }
  startRelogin() {
    if (!this.reloginWindowId || !this.state.windows[this.reloginWindowId] || !loginReady(this.client.device())) return;
    this.loginPurpose = 'relogin';
    return this.run({ windowId: this.reloginWindowId }, this.transport.relogin);
  }
  start() {
    if (!this.canNext() || this.state.step !== 3) return;
    const { workspaceId, windowId, displayName, provider, authType, model } = this.state;
    this.loginPurpose = 'window';
    return this.run({
      workspaceId,
      ...(windowId ? { windowId } : this.opening.isSide() ? this.opening.payload() : displayName.trim() ? { displayName: displayName.trim() } : {}),
      provider,
      authType,
      ...launchOptions(this.launchInput()),
      ...(!windowId && !this.lockedMouse() && !this.opening.isSide() ? { compactKind: this.state.compactKind } : {}),
      ...(!providerUsesPoints(provider) && !windowId && !this.lockedMouse() && !this.opening.isSide() && this.state.wakeItems.length ? { wakeItems: this.state.wakeItems } : {}),
      ...(provider === 'claude' ? (this.state.claudeAccountId ? { claudeAccountId: this.state.claudeAccountId } : {}) : { modelId: this.state.modelOverride.trim() || model }),
      ...(provider === 'claude' && this.state.claudeAccountId && this.state.claudeInherit ? { inheritClaudeSettings: true } : {}),
      ...(canChooseLoginCarry(this.state) && this.state.carryMode === 'transcribe' ? { carry: 'transcribe' } : {}),
    });
  }
  run(args, start = this.transport.start) {
    if (this.state.busy || this.disposed) return;
    const attempt = ++this.attempt;
    this.closeRequested = false; this.cancelRequested = false; this.cancelSentId = null; this.openedLinks.clear();
    this.update({ busy: true, starting: true, cancelling: false, loginPhase: '', disconnected: false, conflictId: null, error: '', linkError: '', installUrl: '', prompt: null, notification: null, notice: null });
    this.running = start(args).then(async result => {
      if (this.disposed || attempt !== this.attempt) return;
      if (typeof result.loginId !== 'string') throw new Error('Invalid login response');
      this.loginId = result.loginId;
      this.update({ starting: false });
      if (this.cancelRequested) await this.performCancel();
      else await this.syncState();
    }).catch(error => {
      if (this.disposed || attempt !== this.attempt) return;
      const purpose = this.loginPurpose;
      this.loginPurpose = ''; this.pendingSecret = null;
      this.update({ busy: false, starting: false, cancelling: false, ...(purpose === 'api-key' ? { apiSaving: false } : {}), wakeError: error.code === 'invalid_wake_items' ? wakeFilesError(error) : '', error: error.status === 409 && error.code === 'login_in_progress' ? loginCopy.conflict : loginCopy.failed,
        conflictId: error.status === 409 && error.code === 'login_in_progress' ? error.loginId || null : null });
      if (this.closeRequested) this.onClosed();
    }).finally(() => { if (attempt === this.attempt) this.running = null; });
    return this.running;
  }
  async respond(promptId, value) {
    if (promptId !== this.state.prompt?.id || this.state.cancelling || this.state.disconnected || this.answerFlight) return false;
    const id = this.loginId;
    this.answerFlight = true;
    return (async () => this.transport.answer(promptId, value))().then(() => true, error => {
      if (id === this.loginId && promptId === this.state.prompt?.id) this.update({ error: error.status === 404 ? loginCopy.expiredPrompt : loginCopy.answerFailed, ...(error.status === 404 ? { prompt: null } : {}) });
      return false;
    }).finally(() => { this.answerFlight = false; });
  }
  async cancelConflict() {
    const id = this.state.conflictId;
    if (!id || this.cancelFlight || !loginReady(this.client.device())) return;
    this.update({ cancelling: true });
    this.cancelFlight = this.transport.cancel(id);
    try { await this.cancelFlight; this.update({ conflictId: null, error: loginCopy.cancelled }); }
    catch (error) { this.update(error.status === 404 ? { conflictId: null, error: loginCopy.cancelled } : { error: loginCopy.cancelFailed }); }
    finally { this.cancelFlight = null; this.update({ cancelling: false }); }
  }
  async performCancel() {
    if (!this.loginId || !this.cancelRequested || this.cancelFlight || this.cancelSentId === this.loginId || !loginReady(this.client.device())) return;
    const id = this.loginId;
    this.cancelSentId = id;
    this.cancelFlight = this.transport.cancel(id);
    try { await this.cancelFlight; }
    catch (error) { if (id === this.loginId && error.status !== 404) {
      this.cancelSentId = null;
      if (loginReady(this.client.device())) { this.cancelRequested = false; this.update({ cancelling: false, error: loginCopy.cancelFailed }); }
    } }
    finally { this.cancelFlight = null; }
    if (id === this.loginId) await this.syncState();
  }
  async cancel(close = false) {
    if (!this.state.busy) return true;
    if (close && this.state.disconnected && !this.state.starting) {
      this.onWarning(loginCopy.abandoned);
      this.abandoned = true;
      return true;
    }
    this.closeRequested ||= close;
    this.cancelRequested = true;
    this.update({ cancelling: true, prompt: null });
    if (!this.state.starting) await this.performCancel();
    return false;
  }
  dispose() {
    if (this.disposed) return;
    this.version++;
    this.api.invalidate();
    this.opening.reset();
    this.disposed = true;
    this.unsubscribe?.(); this.unsubscribeDevice?.();
    this.listeners.clear();
    if (!this.abandoned && this.loginId && !this.cancelFlight && loginReady(this.client.device())) void this.transport.cancel(this.loginId).catch(() => {});
  }
}
