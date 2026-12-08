// 测试用的假 pi 预写分叉：照真 pi 的 rpc 协议走一遍。
// get_state → 回 ready；prompt → 一轮就写成一份四节齐全的交接；stdin 收完就退。
'use strict';

const fs = require('node:fs');

if (process.env.FAKE_PI_FORK_PROBE) {
  const forkIndex = process.argv.indexOf('--fork');
  if (forkIndex >= 0 && process.argv[forkIndex + 1]) {
    const probe = process.env.FAKE_PI_FORK_PROBE;
    try { fs.copyFileSync(process.argv[forkIndex + 1], `${probe}.partial`); fs.renameSync(`${probe}.partial`, probe); } catch {}
  }
}

let buffer = '';
const HANDOFF = [
  '## 正在做',
  '撤回以后接着写。',
  '',
  '## 不属于哪件事的话',
  '没有。',
  '',
  '## 手上还有',
  '没有。',
  '',
  '## 想到但没深入的',
  '没有。',
].join('\n');

function say(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (row.type === 'get_state') {
      say({ type: 'response', command: 'get_state', success: true,
        data: { sessionId: 'fork-session', sessionFile: null, isStreaming: false } });
    } else if (row.type === 'prompt') {
      say({ type: 'response', command: 'prompt', id: row.id, success: true });
      say({ type: 'agent_start' });
      say({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop',
        content: [{ type: 'text', text: HANDOFF }] } });
      say({ type: 'agent_settled' });
    }
  }
});
process.stdin.on('end', () => process.exit(0));
