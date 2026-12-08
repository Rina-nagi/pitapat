export function ordinaryFlowSampleData(room, sampleTool) {
  const at = second => new Date(Date.parse('2026-10-26T16:00:00Z') + second * 1000).toISOString();
  const notice = (id, date, fields) => ({ id, role: 'system', date: at(date), ...fields });
  const tool = (id, started, name, status = 'done') => ({ ...sampleTool, id, name, display: undefined, startedAt: at(started), status });
  const text = (id, started, value) => ({ id, type: 'text', startedAt: at(started), text: value });
  const reply = (id, started, items) => ({ id, role: 'assistant', name: '示例助手', date: at(started), phase: 'done', turn: { id, startedAt: at(started), durationMs: 13000, items } });
  const action = (id, date, type, status, description) => notice(id, date, { backgroundTask: { taskId: id, sessionId: 'sample', kind: 'pi', action: type, status, description } });
  const relay = (phase, text) => ({ kind: 'progress', text, mainWindowPresentation: { peerName: '样张副窗' }, mainWindowMessage: { id: phase, phase } });
  const first = reply('first', 10, [tool('read', 11, 'Read'), tool('write', 14, 'Write', 'error'), { id: 'thought', type: 'thought', startedAt: at(16), durationMs: 1000, status: 'done', text: '这一行仍然可以展开。' }, text('body-1', 18, '我先看了文件，再把长结果拆成两段。'), tool('next-read', 18.2, 'Read'), tool('next-check', 18.4, 'Check'), text('body-between', 18.6, '这是刚才两次工具产出的正文。它紧跟在自己的过程下面。'), text('body-2', 21, '插话后继续：这一段仍是同一轮。')]);
  room.messages = [notice('incoming', 2, { flow: relay('received', '收到副窗来信：\n这是折起来的递话原文。\n它有两行。') }),
    notice('background-incoming', 2.5, { delivery: 'background', text: '收到后台消息', deliveryContent: '后台通知的原文。\n也有两行。' }),
    notice('compacted', 3, { compaction: { phase: 'done', count: 2 } }),
    notice('wash', 4, { washResult: { phase: 'skipped', text: '这次没有换窗，继续原来的会话。' } }),
    notice('hint', 5, { washHint: true, text: '快要换窗了，先收一下手头的记录。' }),
    notice('delivery', 6, { delivery: 'group', text: '收到一条群消息。' }),
    notice('heartbeat', 6.1, { delivery: 'lifetick', text: 'lifetick' }),
    notice('watch', 6.2, { delivery: 'watch', text: '盯梢提醒' }),
    notice('failure', 7, { flow: { kind: 'error', text: '步骤中断。这一行特意放长一点，窄屏折行后仍应从同一列开始。', ts: at(7) } }),
    first, action('launch', 12, 'started', 'running', '整理样张'), action('failed', 15, 'finished', 'failed', '准备第二张图'),
    { id: 'interrupt', role: 'user', date: at(19), text: '先看折起来的样子。' },
    { ...reply('relay', 24, [{ id: 'relay-thought', type: 'thought', startedAt: at(24), status: 'running', text: '先看副窗问的是哪一段。' }, tool('relay-read', 25, 'Read', 'running')]), phase: 'streaming', mainWindowReply: relay('started', '正在回复副窗') },
    { ...reply('relay-done', 30, [{ id: 'relay-done-thought', type: 'thought', startedAt: at(30), durationMs: 2000, status: 'done', text: '对一下副窗的问题。' }, tool('relay-done-read', 32, 'Read')]), mainWindowReply: { ...relay('done', '回复副窗'), mainWindowMessage: { id: 'done', phase: 'done', answer: '两轮之间保留更多呼吸。' } } },
    action('stopped', 44, 'finished', 'stopped', '这是轮次外结束的后台任务')];
  room.active = null;
  room.activity = { ...room.activity, phase: 'thinking', tools: [] };
  return () => {
    room.active = 'live';
    room.messages = [...room.messages, { ...reply('live', 45, [tool('running', 46, 'Read', 'running')]), phase: 'streaming' }];
  };
}
