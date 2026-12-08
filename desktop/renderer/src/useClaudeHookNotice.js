import { useEffect, useState } from 'react';
import { providerRunner } from '../../../kit/launch-options.mjs';
import { claudeHookCount, claudeHookRunner, createClaudeHookPreviewReader } from './workspaceHookReads.js';

function leavesClaude(state) {
  return state.step === 3 && !state.busy && !!state.windowId
    && state.windows[state.windowId]?.runner === claudeHookRunner && providerRunner(state.provider) !== claudeHookRunner;
}

export default function useClaudeHookNotice(client, state, active) {
  const leaving = active && leavesClaude(state), workspaceId = state.workspaceId;
  const [preview, setPreview] = useState(null), [reading, setReading] = useState('idle');
  const [moved, setMoved] = useState(false), [moving, setMoving] = useState(false), [attempt, setAttempt] = useState(0);
  useEffect(() => { setMoved(false); setMoving(false); }, [client, workspaceId]);
  useEffect(() => {
    setPreview(null); setReading('idle');
    if (!leaving || !workspaceId) return;
    setReading('reading');
    const reader = createClaudeHookPreviewReader(client, workspaceId);
    reader.subscribe(({ data, error }) => {
      if (error) setReading('failed');
      else if (data) { setPreview(data); setReading('done'); }
    });
    void reader.read(); return reader.dispose;
  }, [client, workspaceId, leaving, attempt]);
  return {
    preview, failed: reading === 'failed', moving: moving && leaving,
    brandName: state.providers.find(item => providerRunner(item.id) === claudeHookRunner)?.name,
    warn: leaving && !moved && claudeHookCount(preview) > 0,
    checking: leaving && !moved && reading === 'reading',
    start: () => setMoving(true), stop: () => setMoving(false),
    reread: () => { setPreview(null); setReading('reading'); setAttempt(value => value + 1); },
    finish: () => setMoved(true),
  };
}
