import React from 'react';
import Button from './Button.jsx';
import { ErrorState } from './StatusMessage.jsx';
import Onboarding from './Onboarding.jsx';
import OnboardingGuide from './OnboardingGuide.jsx';
import OnboardingTour from './OnboardingTour.jsx';
import UserGuides from './UserGuides.jsx';
import LoginDialog from './LoginDialog.jsx';
import { providerUsesPoints } from '../../../kit/launch-options.mjs';
import { pointsText } from './login-text.js';

export function OnboardingBanners({ flow, view, navigation }) {
  const { onboarding, login: onboardingLogin } = flow;
  return <>{onboarding.record?.state === 'active' && !flow.inOnboarding && <div className="onboarding-return"><Button variant="ghost" onClick={flow.returnToOnboarding}>回到引导</Button>{view === 'device' && navigation?.section === 'keys' && <p>API 按量付费，默认不用。保存了钥匙也不等于同意调用。</p>}</div>}{onboarding.local && onboardingLogin.pendingResult && <div className="onboarding-return"><ErrorState as="div">{onboardingLogin.notice}</ErrorState><Button onClick={onboardingLogin.retry}>重读建窗结果</Button>{onboardingLogin.pendingResult.model?.metered && <Button onClick={onboardingLogin.allowApi}>{providerUsesPoints(onboardingLogin.pendingResult.model.provider) ? pointsText(onboardingLogin.pendingResult.model.provider).mainConsent : '允许这个主窗用 API'}</Button>}</div>}</>;
}

export function OnboardingGuides({ flow, visible, client, devices, deviceClient, onSelectDevice, onReturn, onHome }) {
  return flow.guideVisit > 0 && <UserGuides key={flow.guideVisit} visible={visible} client={client} devices={devices} deviceClient={deviceClient} onNavigate={(record, section) => onSelectDevice(record.deviceId, section.startsWith('onboarding-') ? { name: section, replay: record } : section)} onReturn={onReturn} onHome={onHome} />;
}

export function OnboardingPage({ flow, client, devices, source, deviceClient, onSelectDevice, onHome, onSettings }) {
  const { onboarding, login } = flow;
  return <Onboarding record={onboarding.record} save={onboarding.save} client={client} devices={devices} source={source} deviceClient={deviceClient} onSelectDevice={onSelectDevice} onHome={onHome} onSettings={onSettings} onLogin={login.open} notice={login.notice} pendingResult={login.pendingResult} login={login} onReady={() => flow.navigate('onboarding-chat')} onTour={flow.startTour} onFinish={flow.finish} onFullGuide={flow.openGuides} />;
}

export function OnboardingChatGuide({ flow, client, onDraft }) {
  const { onboarding } = flow;
  return <OnboardingGuide record={onboarding.record} client={client} device={client.device()} save={onboarding.save} onTour={flow.startTour} onFinish={flow.finish} onFullGuide={flow.openGuides} onDraft={onDraft} />;
}

export function OnboardingOverlays({ flow, devices, deviceId, onSelectDevice, onOpenTerminal }) {
  const { onboarding, login } = flow;
  return <>{onboarding.local && <OnboardingTour record={onboarding.record} device={devices.find(device => device.id === onboarding.record?.deviceId)} running={flow.tourRunning} onNavigate={flow.navigate} onStep={tourStep => onboarding.update({ tourStep })} onFinish={flow.finish} />}{login.dialog && <LoginDialog {...login.dialog} onOpenTerminal={command => { const target = login.dialog.client; if (target.deviceId !== deviceId) onSelectDevice(target.deviceId, { name: 'device-terminal', terminalInput: command }); else onOpenTerminal(command); }} skipDevice devices={[login.dialog.client.device()]} deviceClient={() => login.dialog.client} onSelectDevice={() => {}} />}</>;
}
