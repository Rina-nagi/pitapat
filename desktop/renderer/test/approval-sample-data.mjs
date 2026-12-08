export const approvalScenes = ['tool-pending', 'tool-resolved', 'tool-error', 'tool-connecting', 'tool-terminal', 'meeting-pending', 'meeting-resolved', 'process-collapsed', 'process-expanded', 'incomplete', 'meeting-editor-error', 'meeting-editor-connecting'];

export function approvalSampleData(scene) {
  const startedAt = '2026-10-26T16:00:00.000Z';
  const process = scene.startsWith('process-') || scene === 'incomplete';
  const items = [
    { id: 'read', type: 'tool', name: 'Read', status: 'done', startedAt, durationMs: 2000, input: { path: '/sample/theme.css' }, output: 'Read the sample theme.' },
    { id: 'bash', type: 'tool', name: 'Bash', status: scene === 'incomplete' ? 'incomplete' : 'error', startedAt: '2026-10-26T16:00:02.000Z', durationMs: 5000, input: { command: 'npm run sample-check' }, output: scene === 'incomplete' ? 'Interrupted by user.' : 'Sample file missing. The command failed.' },
    ...scene === 'incomplete' ? [] : [{ id: 'retry', type: 'flow', kind: 'retry', text: 'Retrying in 2s', startedAt: '2026-10-26T16:00:07.000Z', durationMs: 1000 }],
  ];
  return {
    agents: {
      sample: { displayName: '示例助手', transport: 'local', runner: 'pi', provider: 'openai-codex', capabilities: { modelSelection: true, modelRequired: true, idleShutdown: true, slashCommands: true, liveCommandList: true }, model: 'gpt-5', state: 'idle', launchReady: true },
      partner: { displayName: '示例伙伴', transport: 'local', runner: 'pi', capabilities: { modelSelection: true, modelRequired: true, idleShutdown: true, slashCommands: true, liveCommandList: true }, state: 'idle', launchReady: true },
    },
    workspaces: [{ id: 'desk', displayName: '样张工作区', windows: ['sample'], workDir: '/sample' }],
    group: [], orders: [], quotas: {}, sessions: {}, avatars: { sample: './assets/dashboard-mascot.png', partner: './assets/dashboard-mascot.png' },
    profile: { name: '界面对齐样张', avatar: './assets/dashboard-mascot.png' },
    transport: 'ready', projectsReady: true, agentsReady: true, ordersReady: true, approvalStream: 'sample', notice: '',
    meetingUpdates: { connection: 0, ids: {} }, meetingRequestsReady: true,
    meetingRequests: scene.startsWith('meeting-') ? [{ id: 'sample-meeting', requester: 'sample', members: ['sample', 'partner'], topic: '一起确认新卡片的阅读与操作体验', reason: '这是一条编写的样张申请；不会真的发起会议。', status: scene === 'meeting-resolved' ? 'approved' : 'pending', createdAt: startedAt }] : [],
    rooms: { sample: {
      state: 'idle', disconnected: scene === 'tool-connecting', approvalsReady: true,
      messages: [
        { id: 'human', role: 'user', name: '示例用户', date: startedAt, text: process ? '下面是合成的过程记录，不会执行命令。' : '下面是确认卡的合成样张，不会触发真实操作。' },
        ...process ? [{ id: 'process', role: 'assistant', name: '示例助手', date: startedAt, phase: scene === 'incomplete' ? 'incomplete' : 'done', turn: { id: 'turn', startedAt, durationMs: scene === 'incomplete' ? 7000 : 8000, items } }] : [],
      ],
      approvals: scene.startsWith('tool-') ? { sample: { requestId: 'sample-approval', source: 'mcp', server: '样张工具', tool: 'bash', title: '运行样张检查', input: { command: 'npm run sample-check', cwd: '/sample/project' }, ...scene === 'tool-resolved' ? { decision: 'allow' } : {} } } : {},
    } },
  };
}
