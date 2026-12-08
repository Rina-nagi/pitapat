import { createDeviceReadSelection } from './deviceReadSelection.js';
import { createApiDraft, modelProbeError, selectApiModel } from './login-api-settings.js';
import { loginCopy } from './login-text.js';

export function createLoginApiReader(flow) {
  const store = createDeviceReadSelection(flow.client, { initial: { view: null }, project: state => state.view });
  return {
    subscribe(listener) {
      let previous;
      return store.subscribe(view => { if (view === previous) return; previous = view; if (view) listener(view); });
    },
    reset() { store.select(null, { reset: true, patch: { view: null } }); },
    models(provider, kind) {
      store.select(provider.id, { reset: true });
      return store.run('models', async ({ readStep, commit }) => {
        const models = await readStep(() => flow.transport.models(provider.id));
        if (kind) {
          const draft = createApiDraft({ kind, provider, model: models[0] || {} });
          commit(models, { view: { patch: { apiDraft: draft, apiModels: models, apiOriginalModels: models, loading: false } } });
        } else {
          const model = models[0]?.id;
          if (!model) throw new Error('missing model');
          const patch = provider.magpie === true
            ? { apiView: 'settings', apiDraft: { kind: 'magpie', providerId: provider.id, supplier: models[0].supplier, model }, apiModels: models, loading: false }
            : { loading: false };
          commit(models, { view: { ...(provider.magpie === true ? {} : { connection: { provider, model } }), patch } });
        }
      }, { failure: () => ({ view: { patch: { ...(kind ? { apiView: 'providers' } : {}), error: loginCopy.modelUnavailable, loading: false } } }) });
    },
    probe(draft, request, originalModels) {
      store.select(draft, { reset: true, patch: { view: { patch: { apiProbing: true, apiProbeError: '', apiErrors: {} } } } });
      return store.run('models', async ({ readStep, commit }) => {
        const models = await readStep(() => flow.transport.probeModels(request));
        const apiModels = models.map(id => ({ id, name: id }));
        const model = apiModels.find(item => item.id === draft.model.trim())?.id || apiModels[0]?.id || draft.model;
        commit(apiModels, { view: { patch: { apiModels, apiDraft: selectApiModel(draft, model, originalModels), apiProbing: false } } });
      }, { failure: error => ({ view: { patch: { apiProbeError: modelProbeError(error), apiProbing: false } } }) });
    },
  };
}
