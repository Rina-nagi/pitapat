import { useLayoutEffect, useRef, useState } from 'react';

const sameScope = (before, after) => before === after
  || (!!before && !!after && before.length === after.length && before.every((value, index) => Object.is(value, after[index])));

function closeSession(own) {
  own.controller?.abort();
  if (own.scope && own.keys.size) own.report(false);
}

function useSubmitLock(onPendingChange, scope) {
  const session = useRef(null), mounted = useRef(false);
  const openSession = (next, report) => ({ scope: next, report, controller: next ? new AbortController() : null, keys: new Set() });
  session.current ??= openSession(scope, onPendingChange);
  useLayoutEffect(() => {
    if (sameScope(session.current.scope, scope)) return;
    closeSession(session.current);
    session.current = openSession(scope, onPendingChange);
  }, [scope]);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      closeSession(session.current);
      session.current = openSession(session.current.scope, session.current.report);
    };
  }, []);
  const isPending = key => session.current.keys.has(key);
  async function run(key, action, { onSuccess, onError } = {}) {
    const own = session.current;
    if (own.keys.has(key)) return { ok: false, skipped: true };
    own.keys.add(key);
    const current = () => mounted.current && session.current === own;
    if (current()) onPendingChange(true);
    const finish = (callback, result) => {
      own.keys.delete(key);
      if (!current()) return;
      onPendingChange(false);
      callback?.(result);
    };
    let value;
    try { value = await action({ signal: own.controller?.signal, current }); }
    catch (error) {
      finish(onError, error);
      return { ok: false, error };
    }
    finish(onSuccess, value);
    return { ok: true, value };
  }
  return { isPending, run, mounted };
}

const defaultErrorText = () => '没保存成功，请再试一次。';

export function useSubmit({ errorText = defaultErrorText } = {}) {
  const [pending, setPending] = useState(false), [error, updateError] = useState(null);
  const lock = useSubmitLock(setPending);
  const setError = value => { if (lock.mounted.current) updateError(value); };
  const run = (action, { onSuccess } = {}) => lock.run(null, () => {
    setError(null);
    return action();
  }, { onSuccess, onError: reason => updateError(errorText(reason)) });
  return { pending, error, setError, run };
}

export function useSubmitEach({ scope, onPendingChange } = {}) {
  const [, refresh] = useState(0);
  const { isPending, run } = useSubmitLock(value => {
    refresh(version => version + 1);
    onPendingChange?.(value);
  }, scope);
  return { isPending, run };
}
