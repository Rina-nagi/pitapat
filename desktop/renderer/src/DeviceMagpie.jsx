import React, { useEffect, useState } from 'react';
import Button from './Button.jsx';

export default function DeviceMagpie({ bridge, visible, onOpenLink }) {
  const [available, setAvailable] = useState(false);
  useEffect(() => {
    setAvailable(false);
    if (!visible || !bridge?.getMagpieAvailable) return;
    let current = true;
    Promise.resolve().then(() => bridge.getMagpieAvailable()).then(value => {
      if (current) setAvailable(value === true);
    }, () => { if (current) setAvailable(false); });
    return () => { current = false; };
  }, [bridge, visible]);
  if (!visible || !available || !onOpenLink) return null;
  return <Button size="compact" onClick={() => onOpenLink('http://127.0.0.1:3430/')}>打开</Button>;
}
