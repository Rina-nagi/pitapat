import { createApiDraft, editApiDraft, providerPayload, selectApiModel, validateApiDraft } from './login-api-settings.js';
import { createLoginApiReader } from './loginApiReader.js';
import { loginCopy, loginErrorText } from './login-text.js';
import { loginReady } from './loginTransport.js';

export const apiFlowDefaults = () => ({
  connectionMethod: '', apiView: 'providers', apiDraft: null, apiModels: [], apiOriginalModels: [], apiErrors: {}, apiProbeError: '', apiProbing: false, apiSaving: false,
});

function providerFailure(error) {
  if (error?.code === 'invalid_models_file') return '这台设备的 pi 配置文件 models.json 读不懂，没改它；修好了再来。';
  if (['unknown_custom_provider', 'unknown_provider'].includes(error?.code)) return '这一家已经不在了，服务商列表已刷新。';
  if (error?.code === 'pi_not_found') return loginCopy.noPi;
  if (error?.code === 'invalid_custom_provider') return '这几项有不对的，检查一下网址和格式。';
  return '没能保存这家服务商，请重试。';
}

export default class LoginApiFlow {
  constructor(flow) {
    this.flow = flow; this.version = 0;
    this.reader = createLoginApiReader(flow);
    this.reader.subscribe(({ patch, connection }) => {
      if (connection) flow.completeApiConnection(connection.provider, connection.model);
      flow.update(patch);
    });
  }
  provider(id) { return this.flow.state.providers.find(provider => provider.id === id); }
  invalidate() { this.version++; this.reader.reset(); }
  reset() { this.invalidate(); this.flow.update({ ...apiFlowDefaults(), loading: false }); }
  backToProviders() {
    if (this.flow.state.busy) return;
    this.invalidate();
    this.flow.update({ apiView: 'providers', apiDraft: null, apiModels: [], apiOriginalModels: [], apiErrors: {}, apiProbeError: '', apiProbing: false, apiSaving: false, loading: false, error: '' });
  }
  openCustom(kind = 'custom') {
    if (this.flow.state.busy) return;
    this.invalidate();
    this.flow.update({ apiView: 'settings', apiDraft: createApiDraft({ kind }), apiModels: [], apiOriginalModels: [], apiErrors: {}, apiProbeError: '', apiProbing: false, apiSaving: false, loading: false, error: '' });
  }
  async openProvider(id, kind) {
    if (this.flow.state.busy) return;
    const provider = this.provider(id);
    if (!provider) return;
    this.invalidate();
    this.flow.update({ loading: true, apiView: 'settings', apiDraft: null, apiModels: [], apiOriginalModels: [], apiErrors: {}, apiProbeError: '', apiProbing: false, apiSaving: false, error: '' });
    await this.reader.models(provider, kind);
  }
  async direct(id) {
    if (this.flow.state.busy) return;
    const provider = this.provider(id);
    if (!provider?.loggedIn) return;
    this.invalidate();
    this.flow.update({ loading: true, error: '' });
    await this.reader.models(provider, null);
  }
  set(field, value) {
    const current = this.flow.state.apiDraft;
    if (this.flow.state.busy || !current) return;
    this.invalidate();
    if (current.kind === 'magpie') {
      const model = field === 'supplier' ? this.flow.state.apiModels.find(item => item.supplier === value)?.id : value;
      this.flow.update({ apiDraft: { ...current, [field]: value, model } });
      return;
    }
    const apiDraft = field === 'model' ? selectApiModel(current, value, this.flow.state.apiOriginalModels) : editApiDraft(current, field, value);
    const restored = current.kind === 'fork' && ['preset', 'official'].includes(apiDraft.kind);
    const endpointChanged = ['baseUrl', 'api'].includes(field);
    this.flow.update({
      apiDraft,
      apiModels: restored ? this.flow.state.apiOriginalModels : endpointChanged ? [] : this.flow.state.apiModels,
      apiErrors: { ...this.flow.state.apiErrors, [field]: '' },
      apiProbing: false,
      apiSaving: false,
      ...(endpointChanged ? { apiProbeError: '' } : {}),
    });
  }
  chooseModel(model) {
    if (!this.flow.state.busy && this.flow.state.apiDraft) this.set('model', model);
  }
  async probe(key) {
    const draft = this.flow.state.apiDraft;
    if (!draft || ['preset', 'official'].includes(draft.kind) || this.flow.state.apiProbing || this.flow.state.busy) return;
    const errors = validateApiDraft({ ...draft, name: draft.name || 'probe', model: draft.model || 'probe' }, this.flow.state.providers);
    const apiErrors = Object.fromEntries(Object.entries(errors).filter(([field]) => ['baseUrl', 'api'].includes(field)));
    const useStored = !key && draft.providerId && draft.credential === 'key';
    if (!key && !useStored) apiErrors.key = '请先填写 key，或者直接手填模型。';
    if (Object.keys(apiErrors).length) { this.flow.update({ apiErrors }); return; }
    this.invalidate();
    await this.reader.probe(draft, useStored ? { providerId: draft.providerId } : { baseUrl: draft.baseUrl.trim(), api: draft.api, key }, this.flow.state.apiOriginalModels);
  }
  completeMagpieConnection(draft) {
    const model = this.flow.state.apiModels.find(item => item.supplier === draft.supplier && item.id === draft.model);
    if (model && loginReady(this.flow.client.device())) this.flow.completeApiConnection(this.provider(draft.providerId), model.id);
  }
  async save(key) {
    const draft = this.flow.state.apiDraft;
    if (!draft || this.flow.state.apiSaving || this.flow.state.busy) return;
    if (draft.kind === 'magpie') return this.completeMagpieConnection(draft);
    const apiErrors = validateApiDraft(draft, this.flow.state.providers, this.flow.state.apiOriginalModels);
    const keepStoredKey = draft.kind === 'edit' && draft.credential === 'key' && !key;
    if (!key && !keepStoredKey) apiErrors.key = '请填写 key。';
    if (Object.keys(apiErrors).length) { this.flow.update({ apiErrors }); return; }
    this.invalidate();
    const version = this.version, revision = this.flow.client.revision();
    this.flow.update({ apiSaving: true, apiErrors: {}, error: '' });
    try {
      let provider = this.provider(draft.sourceProviderId);
      if (draft.kind === 'edit') provider = await this.flow.transport.updateProvider(draft.providerId, providerPayload(draft));
      else if (['custom', 'relay', 'fork'].includes(draft.kind)) provider = await this.flow.transport.addProvider(providerPayload(draft));
      if (!provider) throw new Error('provider missing');
      const sameDevice = !this.flow.disposed && revision === this.flow.client.revision() && loginReady(this.flow.client.device());
      if (sameDevice) this.flow.mergeProvider(provider);
      if (!sameDevice || version !== this.version) return;
      if (keepStoredKey) {
        this.flow.update({ apiSaving: false });
        this.flow.completeApiConnection(provider, draft.model.trim());
        return;
      }
      this.flow.beginApiKey(provider, draft.model.trim(), key);
    } catch (error) {
      if (version !== this.version) return;
      this.flow.update({ apiSaving: false, error: providerFailure(error) });
      if (['unknown_custom_provider', 'unknown_provider'].includes(error?.code)) void this.flow.loadProviders(true);
    }
  }
  terminal(event) {
    this.flow.update({ apiSaving: false });
    if (event.type === 'login_completed') {
      const provider = { ...this.provider(event.provider), loggedIn: true, authSource: 'stored', credential: 'key' };
      this.flow.mergeProvider(provider);
      this.flow.completeApiConnection(provider, this.flow.state.apiDraft?.model?.trim() || this.flow.state.model);
      return;
    }
    if (event.type === 'login_cancelled') {
      this.flow.update({ step: 2, apiView: 'providers', apiDraft: null, apiModels: [], apiOriginalModels: [], apiErrors: {}, apiProbeError: '', error: loginCopy.cancelled });
      return;
    }
    this.flow.update({ step: 2, apiView: 'settings', error: loginErrorText(event) });
  }
}
