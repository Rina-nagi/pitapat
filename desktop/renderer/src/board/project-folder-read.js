export const emptyScan = { busy: false, scan: null };
const failed = '没能查找仓库，请再试一次。';

async function scanWithDeadline(api, path, signal, expire) {
  const timer = setTimeout(expire, 25000);
  const clearDeadline = () => clearTimeout(timer);
  signal.addEventListener('abort', clearDeadline, { once: true });
  try { return await api(`/api/projects/folder-scan?root=${encodeURIComponent(path)}`, { signal }); }
  finally { clearDeadline(); signal.removeEventListener('abort', clearDeadline); }
}

export function scanProjectFolder(store, api, action, onAdd, onNotice) {
  const expire = () => { store.select(null, { reset: true }); onNotice(failed); };
  return store.read(async ({ signal, readStep, commit }) => {
    commit({ busy: true, scan: null });
    const result = await readStep(action);
    if (!result.ok) { commit({ ...emptyScan, notice: result.error.message }); return; }
    if (!result.value) { commit(emptyScan); return; }
    const found = await readStep(() => scanWithDeadline(api, result.value, signal, expire));
    if (found.skipped?.some(item => item.reason === 'no-git')) commit({ ...emptyScan, notice: '这台电脑上没找到 git，暂时找不了仓库。' });
    else if (found.rootIsRepo && found.candidates.length) commit({ ...emptyScan, candidate: found.candidates[0] });
    else commit({ busy: false, scan: found });
  }, {
    onError: (_error, { commit }) => commit({ ...emptyScan, notice: failed }),
    onSettled: () => {
      const { candidate, notice } = store.snapshot();
      if (candidate) onAdd(candidate);
      else if (notice) onNotice(notice);
    },
  });
}
