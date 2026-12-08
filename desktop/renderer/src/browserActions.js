import { useEffect, useRef, useState } from 'react';

export const BROWSER_NOTICE_MS = 4500;
const FAILED = '网页没有打开，请重试。';

export function createBrowserActions(report) {
  let latest = 0;
  return {
    run(start) {
      const id = ++latest;
      report('');
      return Promise.resolve().then(start).then(result => {
        if (result?.ok === false && id === latest) report(result.error?.message || FAILED);
      }, error => {
        if (id === latest) report(error?.message || FAILED);
      });
    },
  };
}

export function useBrowserActions(loading) {
  const [notice, setNotice] = useState('');
  const actions = useRef(null);
  actions.current ??= createBrowserActions(setNotice);
  useEffect(() => { if (loading) setNotice(''); }, [loading]);
  useEffect(() => {
    if (!notice) return undefined;
    const timer = setTimeout(() => setNotice(''), BROWSER_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice]);
  return { notice, run: actions.current.run, dismiss: () => setNotice('') };
}
