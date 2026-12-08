export function toolTitleSampleData() {
  const startedAt = '2026-10-26T16:00:00.000Z';
  const longNote = Array.from('把样张成片从示例机器拷到房间目录，核对文件名、画面尺寸和播放结果，保留命令输出供终端查看。'.repeat(3)).slice(0, 120).join('');
  const entries = [
    ['Bash', { note: '看成片在不在这台机器上' }],
    ['Bash', { note: longNote }],
    ['Bash', { action: 'run' }],
    ['Read', { action: 'read', file: 'INDEX.md' }],
    ['Edit', { action: 'edit', file: 'theme.css' }],
    ['Grep', { action: 'search' }],
    ['WebFetch', { action: 'fetch' }],
    ['mcp__sample__list', undefined],
    ['Bash', undefined],
    ['Bash', { note: '正在检查合成样张的画面尺寸' }, 'running'],
    ['Bash', { note: '检查示例文件是否已经准备好' }, 'error'],
  ];
  const items = entries.map(([name, display, status = 'done'], index) => ({
    id: `tool-${index}`, type: 'tool', name, display, status,
    startedAt: new Date(Date.parse(startedAt) + index * 2000).toISOString(), durationMs: 2000,
    input: name === 'Read' ? { path: '/sample/INDEX.md' } : name === 'Edit' ? { path: '/sample/theme.css', oldText: 'sample-old', newText: 'sample-new' } : { command: `printf 'sample-${index}\\n'` },
    output: status === 'error' ? 'Sample file missing. No real command was run.' : status === 'running' ? 'Checking sample dimensions…' : `sample-${index}`,
  }));
  return {
    agents: { sample: { displayName: '示例助手', transport: 'local', runner: 'pi', provider: 'openai-codex', model: 'gpt-5', state: 'busy', launchReady: true } },
    workspaces: [{ id: 'desk', displayName: '样张工作区', windows: ['sample'], workDir: '/sample' }],
    meetingUpdates: { connection: 0, ids: {} }, group: [], orders: [], quotas: {}, sessions: {}, avatars: { sample: './assets/dashboard-mascot.png' },
    profile: { name: '工具卡样张', avatar: './assets/dashboard-mascot.png' },
    transport: 'ready', projectsReady: true, agentsReady: true, ordersReady: true, approvalStream: 'sample', notice: '', meetingRequestsReady: true, meetingRequests: [],
    rooms: { sample: { state: 'busy', disconnected: false, approvalsReady: true, approvals: {},
      activity: { id: 'activity', word: 'Nibbling', phase: 'running_tool', startedAt: Date.parse(startedAt), stageStartedAt: Date.parse(startedAt), endedAt: null, tools: [items[9]], liveOutput: '', textStreaming: false },
      messages: [
        { id: 'human', role: 'user', name: '示例用户', date: startedAt, text: '这些都是编写的工具记录，不会真的执行命令。' },
        { id: 'tools', role: 'assistant', name: '示例助手', date: startedAt, phase: 'streaming', turn: { version: 1, id: 'turn', startedAt, durationMs: 22000, items } },
      ],
    } },
  };
}
