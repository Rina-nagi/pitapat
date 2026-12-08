import { useEffect, useRef } from 'react';
import { driver } from 'driver.js';
import { onboardingTourSteps, onboardingTourTarget } from './onboardingTourSteps.js';
import 'driver.js/dist/driver.css';

export default function OnboardingTour({ record, device, running, onNavigate, onStep, onFinish }) {
  const handlers = useRef(null);
  handlers.current = { onNavigate, onStep, onFinish };
  useEffect(() => {
    if (!running || record?.state !== 'active' || record.step !== 'guide' || record.guide !== 'tour' || !device) return;
    const step = onboardingTourSteps[record.tourStep - 1];
    let cancelled = false, timer, tour, advanced = false;
    const advance = () => {
      if (cancelled || advanced) return;
      advanced = true;
      if (record.tourStep === 7) handlers.current.onFinish();
      else handlers.current.onStep(record.tourStep + 1);
    };
    handlers.current.onNavigate(step.section);
    const deadline = Date.now() + 2500;
    const show = () => {
      if (cancelled) return;
      const element = onboardingTourTarget(record, device);
      if (!element) {
        if (Date.now() >= deadline) advance();
        else timer = setTimeout(show, 50);
        return;
      }
      element.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      tour = driver({ animate: false, smoothScroll: false, disableActiveInteraction: true, overlayClickBehavior: 'none',
        popoverClass: 'onboarding-tour', showProgress: true, progressText: `认识界面 ${record.tourStep} / 7`,
        showButtons: ['next', 'close'], nextBtnText: record.tourStep === 7 ? '知道了' : '下一步', doneBtnText: record.tourStep === 7 ? '知道了' : '下一步', closeBtnLabel: '跳过',
        onNextClick: advance, onDoneClick: advance, onCloseClick: () => handlers.current.onFinish(),
        onDestroyed: (_element, _step, options) => { if (!cancelled && options.reason === 'escape') handlers.current.onFinish(); },
        onPopoverRender: ({ closeButton, footerButtons }) => { closeButton.textContent = '跳过'; footerButtons.prepend(closeButton); },
        steps: [{ element, popover: { title: step.title, description: step.description } }] });
      tour.drive();
    };
    timer = setTimeout(show, 0);
    return () => { cancelled = true; clearTimeout(timer); tour?.destroy(); };
  }, [running, record?.state, record?.step, record?.guide, record?.tourStep, record?.deviceId, record?.workspaceId, device?.id]);
  return null;
}
