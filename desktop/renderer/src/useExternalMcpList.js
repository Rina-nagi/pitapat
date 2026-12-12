import { useEffect, useRef, useState } from 'react';
import { useSubmitEach } from './useSubmit.js';
import { blankExternalMcpView, createExternalMcpReader } from './externalMcpReads.js';

const POLL_MS = 2000;

export default function useExternalMcpList(client, { noticeImport = false } = {}) {
  const [view, setView] = useState(blankExternalMcpView), [errors, setErrors] = useState({});
  const reader = useRef(null), rows = useSubmitEach({ scope: [client] });
  useEffect(() => {
    const next = createExternalMcpReader(client, { noticeImport });
    reader.current = next; setView(next.snapshot()); setErrors({});
    next.subscribe(setView); next.read();
    return () => { next.dispose(); reader.current = null; };
  }, [client, noticeImport]);
  const waiting = view.entries?.some(entry => entry.enabled && entry.status?.state === 'auth_pending');
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => reader.current?.poll(), POLL_MS);
    return () => clearInterval(timer);
  }, [waiting]);
  const call = name => (...args) => reader.current?.[name](...args);
  const setError = (id, text) => setErrors(current => ({ ...current, [id]: text }));
  const act = (id, request, failure) => rows.run(id, async () => {
    setError(id, '');
    const reply = await request();
    if (Array.isArray(reply?.entries)) reader.current?.replace(reply.entries);
  }, { onError: error => setError(id, failure(error)) });
  return { ...view, errors, busy: rows.isPending, read: call('read'), retry: call('retry'), replace: call('replace'), forget: call('forget'), act };
}
