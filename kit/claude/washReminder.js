'use strict';

const fs = require('node:fs');

async function washReminder() {
  try {
    let input = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) input += chunk;
    const event = JSON.parse(input);
    if (!event || Object.hasOwn(event, 'agent_id')
        || typeof event.session_id !== 'string' || !event.session_id) return;
    const reminder = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
    if (reminder?.session !== event.session_id) return;
    process.stdout.write(JSON.stringify({ hookSpecificOutput: {
      hookEventName: 'PostToolUse',
      additionalContext: '【App 的提醒，不是她说的话，也不是出错】这扇窗过了换窗线：做完手上这一步就收尾回复，别再开新的活；在哪停你自己挑个干净的地方，别停在半截上（比如提交了还没推）。这一轮说完、窗口空下来，App 就换新会话，新会话会照交接接着做。有后台任务在跑的：还要的就等它跑完，不要的现在停掉。',
    } }));
  } catch {}
}

process.stdout.on('error', () => {});
void washReminder();
