import { handoffModes } from './handoffModes.js';

export const onboardingKey = 'mousecrew:onboarding';

export function shouldStartOnboarding({ record, devices, localId, agentsReady, windowCount, deviceError }) {
  if (record) return record.state === 'active';
  return !deviceError && devices.length === 1 && devices[0].id === localId
    && devices[0].kind === 'local' && devices[0].state === 'ready' && devices[0].enabled !== false
    && agentsReady === true && windowCount === 0;
}

function progressRecord(value) {
  if (!value || value.version !== 1 || !['active', 'done', 'skipped'].includes(value.state)
    || !['device', 'workspace', 'model', 'docs', 'build', 'vector', 'guide'].includes(value.step)) return null;
  if (value.step === 'guide' && (!['receipt', 'intro', 'tour'].includes(value.guide)
    || (value.guide === 'tour' && (!Number.isInteger(value.tourStep) || value.tourStep < 1 || value.tourStep > 7)))) return null;
  const id = input => typeof input === 'string' ? input : '';
  const wakeItems = Array.isArray(value.wakeItems) ? value.wakeItems.filter(item => item?.mode === 'file' && typeof item.path === 'string' && typeof item.name === 'string').map(item => ({ name: item.name, mode: 'file', path: item.path, maxBytes: 9000 })) : [];
  return { version: 1, state: value.state, step: value.step, deviceId: id(value.deviceId), workspaceId: id(value.workspaceId),
    model: value.model ? { provider: id(value.model.provider), authType: id(value.model.authType), claudeAccountId: id(value.model.claudeAccountId), metered: value.model.metered === true } : null,
    compactKind: handoffModes.some(mode => mode.value === value.compactKind) ? value.compactKind : null,
    defaultCompactKind: handoffModes.some(mode => mode.value === value.defaultCompactKind) ? value.defaultCompactKind : null,
    mainWindowId: id(value.mainWindowId), guide: value.guide || 'receipt', tourStep: value.tourStep || 1,
    wakeItems, wakeStatus: ['pending', 'saved'].includes(value.wakeStatus) ? value.wakeStatus : wakeItems.length ? 'pending' : 'none',
    mainAgent: ['set', 'kept'].includes(value.mainAgent) ? value.mainAgent : 'pending',
    sessionRefresh: ['pending', 'requested', 'done'].includes(value.sessionRefresh) ? value.sessionRefresh : 'none', sessionBefore: id(value.sessionBefore) };
}

export function createOnboardingProgress(getStorage) {
  let record, loaded = false;
  const listeners = new Set();
  const read = () => {
    if (!loaded) {
      loaded = true;
      record = null;
      try {
        const raw = getStorage()?.getItem(onboardingKey);
        if (raw != null) {
          try { record = progressRecord(JSON.parse(raw)) || { state: 'unavailable' }; }
          catch { record = { state: 'unavailable' }; }
        }
      } catch { /* Keep progress in memory when storage is unavailable. */ }
    }
    return record;
  };
  return {
    read,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    save(value) {
      const next = progressRecord(value);
      if (!next) throw new Error('引导进度无效');
      record = next; loaded = true;
      try { getStorage()?.setItem(onboardingKey, JSON.stringify(record)); } catch { /* This session still retains progress. */ }
      listeners.forEach(listener => listener(record));
      return record;
    },
  };
}

export const onboardingProgress = createOnboardingProgress(() => globalThis.localStorage);
export const initialOnboarding = () => ({ version: 1, state: 'active', step: 'device', deviceId: '', workspaceId: '', model: null, mainWindowId: '' });
