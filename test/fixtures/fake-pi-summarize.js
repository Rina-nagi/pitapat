// 假的 pi `--print`：先记下收到的参数、环境、工作目录、pid，再按 FAKE_PI_MODE 演一面对。
// 被测的是后台怎么起 pi、怎么判结果；真的模型、真的登录这张单不碰。
const fs = require('node:fs');

const mode = process.env.FAKE_PI_MODE || 'ok';
const report = process.env.FAKE_PI_REPORT;
const ARGV = process.argv.slice(2);

function write(fields) {
  fs.writeFileSync(report, JSON.stringify({
    argv: ARGV,
    cwd: process.cwd(),
    cwdEntries: fs.readdirSync(process.cwd()),
    pid: process.pid,
    env: {
      PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR ?? null,
      ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE ?? null,
    },
    ...fields,
  }));
}

function summaryText() {
  const counter = process.env.FAKE_PI_COUNTER;
  if (!counter) return 'FAKE-PI-SUMMARY';
  let run = 1;
  try {
    run = Number(fs.readFileSync(counter, 'utf8')) + 1;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  fs.writeFileSync(counter, String(run));
  return `FAKE-PI-SUMMARY-${run}`;
}

write({ stdinBytes: null });

if (mode === 'early-exit') process.exit(3);
if (mode === 'stderr') {
  process.stderr.write(`No API key found for openai-codex. (${__filename})\n`);
  process.exit(1);
}
if (mode === 'hold') {
  setInterval(() => {}, 1000);
} else {
  let bytes = 0;
  process.stdin.on('data', (chunk) => { bytes += chunk.length; });
  process.stdin.on('end', () => {
    write({ stdinBytes: bytes });
    if (mode === 'empty') process.exit(0);
    if (mode === 'slow') {
      setTimeout(() => process.stdout.write(summaryText()), Number(process.env.FAKE_PI_DELAY_MS || 300));
    } else process.stdout.write(summaryText());
  });
}