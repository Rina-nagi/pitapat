import { useEffect, useRef, useState } from 'react';
import { initialOnboarding, onboardingProgress, shouldStartOnboarding } from './onboardingProgress.js';

export default function useOnboarding({ client, devices, source, crew, onOpen }) {
  const [record, setRecord] = useState(onboardingProgress.read);
  const opened = useRef(false);
  const local = client.device()?.kind === 'local';
  useEffect(() => {
    const unsubscribe = onboardingProgress.subscribe(setRecord);
    setRecord(onboardingProgress.read());
    return unsubscribe;
  }, []);
  useEffect(() => {
    if (!local) return;
    if (!opened.current && shouldStartOnboarding({ record, devices, localId: client.deviceId,
      agentsReady: crew.agentsReady, windowCount: Object.keys(crew.agents).length, deviceError: source?.error?.() })) {
      opened.current = true;
      if (!record) onboardingProgress.save(initialOnboarding());
      onOpen();
    }
    if (record?.state === 'active' && record.deviceId && !devices.some(device => device.id === record.deviceId) && !source?.error?.()) {
      if (record.step === 'guide') onboardingProgress.save({ ...record, step: 'build', mainWindowId: '', mainAgent: 'pending', sessionRefresh: 'none' });
      else if (record.step !== 'build') onboardingProgress.save(initialOnboarding());
    }
  }, [local, record, devices, crew.agentsReady, crew.agents, client, source]);
  return { record, local, save: onboardingProgress.save, update: patch => onboardingProgress.save({ ...onboardingProgress.read(), ...patch }) };
}
