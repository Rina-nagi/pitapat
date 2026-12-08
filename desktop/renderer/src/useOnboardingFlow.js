import { useEffect, useState } from 'react';
import useOnboarding from './useOnboarding.js';
import useOnboardingLogin from './useOnboardingLogin.js';
import { onboardingProgress } from './onboardingProgress.js';
import { createConversationSelectionReader } from './conversationSelectionReader.js';

export const onboardingSections = ['onboarding', 'onboarding-chat', 'onboarding-workspace', 'onboarding-dashboard', 'onboarding-tour'];
const chatSections = ['onboarding-chat', 'onboarding-workspace'];
const sectionOf = navigation => typeof navigation?.section === 'object' ? navigation.section.name : navigation?.section;
const replayOf = navigation => navigation?.section?.replay || onboardingProgress.read();

export default function useOnboardingFlow({ client, devices, source, crew, view, setView, selected, navigation, onSelectDevice, onOpenChat, onChatSection }) {
  const deviceId = client.deviceId;
  const [tourRunning, setTourRunning] = useState(false);
  const [guideVisit, setGuideVisit] = useState(0);
  const onboarding = useOnboarding({ client, devices, source, crew, onOpen: () => setView('onboarding') });
  const login = useOnboardingLogin();
  const local = devices.find(device => device.kind === 'local');
  const returnToOnboarding = () => {
    if (local?.id === deviceId) { setTourRunning(false); setView('onboarding'); }
    else if (local) onSelectDevice(local.id, 'onboarding');
  };
  const navigate = section => onSelectDevice(onboardingProgress.read().deviceId, section);
  const finish = () => { onboarding.update({ state: 'done' }); setTourRunning(false); navigate('onboarding-chat'); };
  const startTour = () => {
    if (local?.id === deviceId) { onboarding.update({ guide: 'tour' }); setTourRunning(true); }
    else if (local) onSelectDevice(local.id, 'onboarding-tour');
  };
  useEffect(() => {
    const section = sectionOf(navigation), record = replayOf(navigation);
    if (!onboardingSections.includes(section) || (section !== 'onboarding' && record?.step !== 'guide')) return;
    if (section === 'onboarding-tour') { setTourRunning(true); onboarding.save({ ...record, guide: 'tour' }); return; }
    if (chatSections.includes(section)) onOpenChat(record.mainWindowId);
    else setView(section === 'onboarding' ? 'onboarding' : 'dashboard');
    if (section === 'onboarding') setTourRunning(false);
  }, [navigation]);
  useEffect(() => {
    if (chatSections.includes(sectionOf(navigation)) && selected === replayOf(navigation)?.mainWindowId) onChatSection();
  }, [navigation, selected]);
  useEffect(() => {
    const record = onboarding.record;
    if (record?.state !== 'active' || record.step !== 'device' || record.deviceId !== deviceId || !record.mainWindowId) return;
    if (view === 'conversation' && selected === record.mainWindowId && crew.agentsReady && crew.agents[selected]) onboarding.update({ state: 'done' });
  }, [onboarding.record, view, selected, crew.agentsReady, crew.agents]);
  useEffect(() => {
    const record = onboarding.record;
    if (record?.state !== 'active' || record.step !== 'guide' || record.deviceId !== deviceId || !crew.agentsReady || crew.agents[record.mainWindowId]) return;
    const reader = createConversationSelectionReader(record, () => client.api('/api/agents/status'));
    void reader.start(({ data: windows }) => {
      if (windows && onboardingProgress.read() === record && !windows[record.mainWindowId]) {
        onboarding.save({ ...record, step: 'build', mainWindowId: '', mainAgent: 'pending', sessionRefresh: 'none' }); returnToOnboarding();
      }
    });
    return reader.dispose;
  }, [onboarding.record, crew.agentsReady, crew.agents, client]);
  const record = onboarding.record;
  return {
    onboarding, login, tourRunning, guideVisit, returnToOnboarding, navigate, finish, startTour,
    inOnboarding: onboarding.local && record?.state === 'active' && view === 'onboarding',
    openGuides: () => { setGuideVisit(value => value + 1); setView('guides'); },
    chatGuide: (windowId, paging) => !!paging && record?.deviceId === deviceId && record.mainWindowId === windowId && record.step === 'guide' && ['active', 'done'].includes(record.state) && (record.state === 'done' || record.guide !== 'tour') && !tourRunning,
  };
}
