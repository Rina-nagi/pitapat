import { createRetainedSelection } from './retainedSelection.js';

const STORAGE_PREFIX = 'mousecrew.mouseCopy.jobs.v1:';
const POLL_INTERVAL_MS = 1500;
const STORED_SETTLED_LIMIT = 20;

function storage() {
  try { return globalThis.localStorage || null; } catch { return null; }
}

function readStoredJobs(deviceId) {
  try {
    const raw = storage()?.getItem(`${STORAGE_PREFIX}${deviceId}`);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter(item => item && typeof item.id === 'string') : [];
  } catch {
    return [];
  }
}

function stillNeeded(job) {
  return job.state === 'running' || (job.batchId && !job.batchSettled);
}

function writeStoredJobs(deviceId, jobs) {
  try {
    const recent = new Set(jobs.slice(-STORED_SETTLED_LIMIT));
    const kept = jobs.filter(item => recent.has(item) || stillNeeded(item));
    storage()?.setItem(`${STORAGE_PREFIX}${deviceId}`, JSON.stringify(kept));
  } catch {}
}

export function jobDisplayError(job) {
  if (!job) return '';
  if (job.state === 'missing') return job.error?.message || '没有这笔拷贝记录，请确认目标设备后重试。';
  if (job.error?.message) return job.error.message;
  return '';
}

export function createMouseCopyJobsStore({ client, onJobDone, onBatchSettled, pollMs = POLL_INTERVAL_MS }) {
  const deviceId = client.deviceId || 'local';
  let jobs = readStoredJobs(deviceId);
  let timer = null;
  let active = true;
  const listeners = new Set();
  const startingBatches = new Set();

  const pollStore = createRetainedSelection({
    revision: () => client.revision?.() ?? 0,
    initial: {},
    cacheLimit: 0,
    project: state => state,
  });
  pollStore.select(deviceId, { reset: true });

  const emit = () => {
    writeStoredJobs(deviceId, jobs);
    const snapshot = [...jobs];
    for (const listener of listeners) listener(snapshot);
  };

  const replaceJob = (id, updater) => {
    const index = jobs.findIndex(item => item.id === id);
    if (index < 0) return null;
    const updated = updater(jobs[index]);
    jobs = [...jobs.slice(0, index), updated, ...jobs.slice(index + 1)];
    emit();
    return updated;
  };

  const settleBatches = () => {
    const open = new Map();
    for (const job of jobs) {
      if (!job.batchId || job.batchSettled || startingBatches.has(job.batchId)) continue;
      open.set(job.batchId, [...(open.get(job.batchId) || []), job]);
    }
    for (const [batchId, list] of open) {
      if (list.some(job => job.state === 'running')) continue;
      jobs = jobs.map(job => (job.batchId === batchId ? { ...job, batchSettled: true } : job));
      emit();
      onBatchSettled?.(list);
    }
  };

  const schedule = () => {
    if (!active || timer) return;
    if (!jobs.some(item => item.state === 'running')) return;
    timer = setTimeout(() => {
      timer = null;
      void pollRunning();
    }, pollMs);
  };

  const pollRunning = () => {
    const running = jobs.filter(item => item.state === 'running');
    if (!running.length || !active) return Promise.resolve();
    return pollStore.run('poll-jobs', async ({ signal, readStep }) => {
      for (const entry of running) {
        try {
          const latest = await readStep(() => client.api(`/api/mouse-copy/${encodeURIComponent(entry.id)}`, { cache: 'no-store', signal }));
          const merged = replaceJob(entry.id, current => ({
            ...current,
            state: latest.state || current.state,
            step: latest.step ?? current.step,
            error: latest.error ?? null,
            workspaceId: latest.workspaceId ?? current.workspaceId,
          }));
          if (merged?.state === 'done' && !merged.notified) {
            replaceJob(entry.id, current => ({ ...current, notified: true }));
            onJobDone?.(merged);
          }
        } catch (error) {
          if (error?.status === 404) {
            replaceJob(entry.id, current => ({
              ...current,
              state: 'missing',
              error: { code: 'not_found', message: error.message || '没有这笔拷贝。' },
            }));
          } else if (error?.name === 'AbortError') {
            throw error;
          }
        }
      }
      settleBatches();
    }, { onSettled: schedule });
  };

  const startBatch = async (items, { retryHubOnDone = false } = {}) => {
    const results = [];
    const batchId = `batch-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    startingBatches.add(batchId);
    for (const item of items) {
      const payload = item.direction === 'to_home'
        ? { direction: 'to_home', device: item.device, mouse: item.mouse, mode: item.mode, target: item.mode === 'overwrite' ? item.target : null }
        : { direction: 'to_member', device: item.device, workspace: item.workspace, mode: item.mode, target: item.mode === 'overwrite' ? item.target : null };
      try {
        const reply = await client.api('/api/mouse-copy', { method: 'POST', body: payload });
        const job = reply?.job;
        if (job?.id) {
          const record = {
            ...job,
            displayName: item.displayName,
            destinationName: item.destinationName || '',
            landsHere: !!item.landsHere,
            sourceWorkspaceId: item.sourceWorkspaceId || null,
            batchId,
            retryHubOnDone: !!retryHubOnDone,
            notified: false,
          };
          jobs = [...jobs.filter(row => row.id !== record.id), record];
          emit();
          results.push({ ok: true, key: item.key, job: record });
          if (record.state === 'done') {
            replaceJob(record.id, current => ({ ...current, notified: true }));
            onJobDone?.(record);
          }
        }
      } catch (error) {
        results.push({ ok: false, key: item.key, message: error?.message || '发起复制失败。' });
      }
    }
    startingBatches.delete(batchId);
    settleBatches();
    schedule();
    return results;
  };

  if (jobs.some(item => item.state === 'running')) void pollRunning();

  return {
    snapshot: () => [...jobs],
    subscribe(listener) {
      listeners.add(listener);
      listener([...jobs]);
      return () => listeners.delete(listener);
    },
    startBatch,
    pollNow: pollRunning,
    dismiss(id) {
      jobs = jobs.filter(item => item.id !== id);
      emit();
    },
    dispose() {
      active = false;
      clearTimeout(timer);
      timer = null;
      pollStore.dispose();
      listeners.clear();
    },
  };
}
