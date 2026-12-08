import { useBoardRead } from './board-read-store.js';

export default function useMapItemText(api, project, mapItem) {
  return useBoardRead('', [api, project, mapItem], async ({ signal, readStep, commit }) => {
    if (!project || mapItem == null || mapItem === '') return;
    const payload = await readStep(() => api(`/api/maps/${encodeURIComponent(project)}?item=${encodeURIComponent(mapItem)}`, { signal }));
    commit(payload?.item?.text || '');
  });
}
