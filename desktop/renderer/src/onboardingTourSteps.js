export const onboardingTourSteps = [
  { section: 'onboarding-workspace', title: '工作区设置在这里', description: '改名字、工作用的说明书和这组窗口的设置。旁边 ＋ 是在这个工作区新建窗口。' },
  { section: 'onboarding-workspace', title: '先点设备名', description: '打开这台设备的状态页。你要找的日志、用量都在里面，不在窗口自己的设置里。' },
  { section: 'logs', title: '出问题先看这里', description: '上翻看旧日志会停住跟随，回到底部再跟最新的。没有读到时写读不到，不当成没有错误。' },
  { section: 'onboarding-chat', title: '在这里说第一句', description: '输入后由你发送。顶栏浏览器/文件看资料；齿轮是窗口设置；⋯ 看会话记录。现在不会代你发话。' },
  { section: 'onboarding-dashboard', title: '看工作，先回首页', description: '项目与线程、文件、用户指南都从 Dashboard 进去。这里只带路，不自动创建项目。' },
  { section: 'onboarding-dashboard', title: '项目、计划和工单在这里', description: '看做到哪、谁在干、什么事等你拍板。还没有项目时，先和主 agent 说想做什么。' },
  { section: 'usage', title: '这里看用量', description: '多个岗位可能共用订阅额度。取不到就显示未知；不要把订阅估算看成额外收费。' },
];

export function onboardingTourTarget(record, device) {
  const app = document.querySelector(`.desktop[data-device="${CSS.escape(device.id)}"]:not([hidden])`);
  if (!app) return null;
  const sidebar = app.querySelector(`[data-sidebar-device="${CSS.escape(device.id)}"]`) || app;
  const scope = record.tourStep <= 2 && device.kind !== 'local' ? sidebar : app;
  const selectors = [
    `[data-room="${CSS.escape(record.workspaceId)}"] .workspace-actions [aria-label^="设置"]`,
    device.kind === 'local' ? '.connection-trigger' : '.sidebar-device-name',
    '.device-log-section', '.composer-stack', '.sidebar-home', '[data-tour="projects"]', '.device-usage',
  ];
  const matches = [...(record.tourStep === 1 ? sidebar : scope).querySelectorAll(selectors[record.tourStep - 1])].filter(element => element.checkVisibility());
  return matches.length === 1 ? matches[0] : null;
}
