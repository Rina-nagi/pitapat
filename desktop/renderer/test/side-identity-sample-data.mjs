import { sidebarSampleData } from './sidebar-sample-data.mjs';

export const identityNames = {
  mouse: 'frontend',
  longMouse: '清晨花园里的奶糖小仓鼠',
  side: '旧窗口别称 · 对话界面 · 名字显示整理',
  sleep: '已收窗口别称 · 历史阅读整理',
  waiting: '等待窗口别称 · 工具确认整理',
  thread: '对话界面 · 很长的名字与线索显示整理',
};

export function sideIdentitySampleData(remote) {
  const data = sidebarSampleData(remote);
  if (remote) return data;
  delete data.agents.expired;
  delete data.rooms.expired;
  data.agents.sample.displayName = identityNames.side;
  data.agents.sleep.displayName = identityNames.sleep;
  data.agents.waiting.displayName = identityNames.waiting;
  data.agents.primary = { ...data.agents.sample, displayName: identityNames.mouse };
  data.rooms.primary = { ...data.rooms.sample, approvals: {}, messages: [{ id: 'primary-reply', role: 'assistant', text: '这是主窗的合成对话。', date: '2026-10-26T16:00:00Z' }] };
  data.rooms.sample.messages = [{ id: 'side-reply', role: 'assistant', text: '这是副窗的合成对话；显示变短，窗口地址仍是原来的整名。', date: '2026-10-26T16:00:00Z' }];
  data.avatars = {};
  data.workspaces = [{ id: 'desk', displayName: '样张工作区', windows: ['primary', 'sample', 'sleep'], workDir: '/sample' }];
  data.sideWindows = ['sample', 'sleep', 'waiting'].map(id => ({
    id, workspace: 'desk', displayName: data.agents[id].displayName, mouseName: identityNames.mouse,
    side: { branch: `${id}-line`, parentThread: id === 'sample' ? identityNames.thread : id === 'sleep' ? '历史阅读整理' : '工具确认整理', collected: id === 'sleep' },
  }));
  data.meetingRequests = [];
  return data;
}

export function sideIdentityHomeData() {
  return {
    enabled: true, connected: true, name: '样张家群', unread: 0, members: [identityNames.mouse, identityNames.side],
    messages: [
      { id: 'home-primary', sender: identityNames.mouse, displayName: identityNames.mouse, content: '我在主窗，今天一起整理名字。' },
      { id: 'home-side', sender: identityNames.side, displayName: identityNames.side, content: '我在副窗，接着这条线讨论；名字下面会写清是哪条线。' },
    ].map(message => ({ ...message, attachments: [], time: '2026-10-26T16:00:00Z', timeSource: 'home' })),
    outbox: [], draft: '', setDraft() {}, send() {}, retry() {},
  };
}
