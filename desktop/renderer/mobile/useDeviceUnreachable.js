import { useEffect, useState } from 'react';

export default function useDeviceUnreachable({ connected, deviceId, source }) {
  const [unreachable, setUnreachable] = useState(false), [retryCount, setRetryCount] = useState(0);
  useEffect(() => {
    setUnreachable(false);
    if (connected) return;
    const timer = setTimeout(() => setUnreachable(true), 10000);
    return () => clearTimeout(timer);
  }, [connected, retryCount, deviceId]);
  const retry = () => { setRetryCount(value => value + 1); source.retry(deviceId); };
  return { unreachable, retry };
}
