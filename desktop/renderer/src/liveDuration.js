import { useEffect, useState } from 'react';

export function liveDurationMs(startedAt, now) {
  const start = Date.parse(startedAt);
  if (!Number.isFinite(start) || !Number.isFinite(now)) return 0;
  return Math.floor(Math.max(0, now - start) / 1000) * 1000;
}

export function useLiveClock(active) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return undefined;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}
