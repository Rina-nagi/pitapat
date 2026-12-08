import { useEffect, useRef, useState } from 'react';
import { boardApiErrorMessage } from './board-api-error.js';

export default function useProjectDiscovery(api, active, revision, projects, registryMode) {
  const [state, setState] = useState({ mode: 'unknown', status: 'loading', consent: null, candidates: [], skipped: [], busy: false, error: '' });
  const [refresh, setRefresh] = useState(0);
  const generation = useRef(0);
  const session = useRef(0);
  const writeLock = useRef(null);
  const scan = useRef(null);
  const registry = useRef(null);
  const signature = JSON.stringify(projects.map(project => [project.id, project.repos === null ? null : [...(project.repos || [])].sort(), Boolean(project.archived)]).sort((a, b) => a[0].localeCompare(b[0])));

  useEffect(() => {
    session.current++;
    return () => { session.current++; };
  }, [api, active]);

  useEffect(() => {
    if (!active) { registry.current = null; return; }
    if (registryMode !== 'local') return;
    const previous = registry.current;
    registry.current = { api, signature };
    if (previous?.api === api && previous.signature !== signature) setRefresh(value => value + 1);
  }, [api, active, signature, registryMode]);

  useEffect(() => {
    const mine = ++generation.current;
    if (!active) return () => { generation.current++; };
    let disposed = false;
    async function read() {
      let request;
      try {
        if (scan.current) await scan.current.catch(() => {});
        if (writeLock.current) await writeLock.current.catch(() => {});
        if (disposed || mine !== generation.current) return;
        request = api('/api/projects/candidates');
        scan.current = request;
        const result = await request;
        if (disposed || mine !== generation.current) return;
        setState(current => ({ mode: 'local', status: 'ok', consent: result.consent, homeDir: result.homeDir, candidates: result.candidates || [], skipped: result.skipped || [], busy: false, error: current.error }));
      } catch (error) {
        if (disposed || mine !== generation.current) return;
        setState(current => error.status === 409
          ? { ...current, mode: 'readonly', status: 'ok', candidates: [], skipped: [], busy: false, error: '' }
          : { ...current, status: 'failed', candidates: [], skipped: [], busy: false });
      } finally { if (scan.current === request) scan.current = null; }
    }
    read();
    return () => { disposed = true; generation.current++; };
  }, [api, active, revision, refresh]);

  async function changeConsent(allow) {
    if (writeLock.current || state.mode !== 'local') return;
    const mine = session.current;
    generation.current++;
    writeLock.current = Promise.resolve().then(() => api('/api/projects/discovery-consent', { method: 'PUT', body: { allow } }));
    setState(current => ({ ...current, busy: true, error: '' }));
    try {
      await writeLock.current;
    } catch (error) {
      if (mine === session.current) setState(current => ({ ...current, error: boardApiErrorMessage(error, '没能保存，请再试一次。') }));
    } finally {
      writeLock.current = null;
      if (mine === session.current) {
        generation.current++;
        setState(current => ({ ...current, busy: false }));
        setRefresh(value => value + 1);
      }
    }
  }

  return { ...state, changeConsent, retry: () => setRefresh(value => value + 1) };
}
