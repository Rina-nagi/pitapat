import { useLayoutEffect, useRef, useState } from 'react';
import { copyText } from './copyText.js';

const idle = { notice: '', busy: false };

export default function useCopyText(scope, { clipboard, exclusive = false } = {}) {
  const [state, setState] = useState(idle);
  const active = useRef(null);
  useLayoutEffect(() => {
    const session = { attempt: 0, timer: null, pending: false };
    active.current = session;
    setState(idle);
    return () => { active.current = null; clearTimeout(session.timer); };
  }, scope);

  const copy = async (value, { fallback = '', isValid = () => true, report } = {}) => {
    const session = active.current;
    if (!session || (exclusive && session.pending) || !isValid()) return;
    const attempt = ++session.attempt;
    clearTimeout(session.timer);
    session.pending = true;
    if (!report) setState({ notice: '', busy: true });
    const result = await copyText(value, clipboard);
    if (active.current !== session || attempt !== session.attempt) return;
    session.pending = false;
    if (!isValid()) { if (!report) setState(idle); return; }
    if (report) { report(result); return; }
    const notice = !result.ok && fallback ? `${result.message}。${fallback}` : result.message;
    setState({ notice, busy: false });
    if (result.ok) session.timer = setTimeout(() => setState(idle), 2000);
  };
  return { ...state, copy };
}
