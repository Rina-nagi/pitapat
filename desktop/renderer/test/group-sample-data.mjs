import { approvalSampleData } from './approval-sample-data.mjs';

export function groupSampleData() {
  const data = approvalSampleData('group');
  const main = { transport: 'local', runner: 'pi', provider: 'openai-codex', model: 'sample', state: 'idle', launchReady: true };
  data.agents = {
    'b-side': { ...main, displayName: '乙 · 故事线', workspace: 'b', side: { collected: false, parentThread: '故事线' } },
    'a-sleep': { ...main, displayName: '甲 · 已收的界面线', workspace: 'a', side: { collected: true, parentThread: '已收的界面线' } },
    a: { ...main, displayName: '甲', workspace: 'a' },
    b: { ...main, displayName: '乙', workspace: 'b' },
    'a-side': { ...main, displayName: '甲 · 界面线', workspace: 'a', side: { collected: false, parentThread: '界面线' } },
  };
  data.sideWindows = Object.entries(data.agents).filter(([, agent]) => agent.side).map(([id, agent]) => ({ id, ...agent }));
  data.workspaces = [{ id: 'a', displayName: '界面工作区', windows: ['a', 'a-side', 'a-sleep'], workDir: '/sample/a' }, { id: 'b', displayName: '故事工作区', windows: ['b', 'b-side'], workDir: '/sample/b' }];
  data.sideWindowWorkspaces = [{ workspace: 'a', limit: 3, awake: 1 }, { workspace: 'b', limit: 3, awake: 1 }];
  data.sideWindowQueued = [];
  data.rooms = Object.fromEntries(Object.keys(data.agents).map(id => [id, { state: 'idle', disconnected: false, approvalsReady: true, approvals: {}, messages: [] }]));
  data.avatars = Object.fromEntries(Object.keys(data.agents).map(id => [id, './assets/dashboard-mascot.png']));
  data.group = [{ id: 'group-sample', role: 'user', name: '样张用户', text: '这里是合成群聊，只检查名单和名字，不会唤醒真实窗口。', date: '2026-11-05T05:00:00Z' }];
  return data;
}

export function crowdedGroupSampleData() {
  const data = groupSampleData();
  for (let index = 0; index < 16; index++) {
    const id = `crowded-${index}`;
    data.agents[id] = { ...data.agents.a, displayName: `样张窗口${index + 1}`, workspace: id };
    data.rooms[id] = { ...data.rooms.a };
    data.avatars[id] = './assets/dashboard-mascot.png';
  }
  return data;
}

export const groupSampleHome = {
  enabled: true, connected: true, name: '样张家群', unread: 0, members: ['家里的朋友', '名字里有 · 的朋友'],
  messages: [{ id: 'home-sample', homeMessageId: 1, sender: '家里的朋友', content: '这是家桥字符串成员的合成样张，不猜主副窗身份。', time: '2026-11-05T05:00:00Z', timeSource: 'home', attachments: [] }], outbox: [], draft: '',
};
