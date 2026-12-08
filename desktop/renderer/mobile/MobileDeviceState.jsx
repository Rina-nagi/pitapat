import React, { useEffect } from 'react';
import useCrew from '../src/useCrew.js';
import { useDraftRestore } from '../src/usePrivateDrafts.js';

function MobileDeviceState({ client, selected, onState, onRestoreDrafts }) {
  const crew = useCrew(client, selected);
  useEffect(() => { onState(client.deviceId, crew); }, [crew, client, onState]);
  useDraftRestore(crew, items => onRestoreDrafts(client.deviceId, items));
  return null;
}

export default React.memo(MobileDeviceState);
