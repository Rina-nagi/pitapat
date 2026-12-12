'use strict';

function modelsFromCatalog(text) {
  let parsed;
  try { parsed = JSON.parse(text); } catch { throw new Error('Kiro model list is not JSON.'); }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.models)) {
    throw new Error('Kiro model list has no models array.');
  }
  return parsed.models.map(model => {
    if (!model || typeof model !== 'object' || typeof model.model_id !== 'string' || !model.model_id.trim()) {
      throw new Error('Kiro model entry has no model_id.');
    }
    return { id: model.model_id, name: typeof model.model_name === 'string' && model.model_name.trim() ? model.model_name : model.model_id,
      thinkingLevels: [], contextWindow: Number.isFinite(model.context_window_tokens) ? model.context_window_tokens : null };
  });
}

module.exports = modelsFromCatalog;
