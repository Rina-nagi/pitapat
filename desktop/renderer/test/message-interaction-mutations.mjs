import { cpSync, mkdtempSync, readFileSync, writeFileSync, symlinkSync, rmSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
const renderer = fileURLToPath(new URL('..', import.meta.url)), output = process.argv[2];
if (!path.isAbsolute(output || '')) throw Error('Expected absolute output directory');
mkdirSync(output, { recursive: true });
const cases = [
  ['rendered-text', [['src/messageCopyText.js', [["? text : null", "? text.replaceAll('**', '') : null"]]]], 'message-copy-text', '', ['user original']],
  ['tools-in-copy', [['src/messageCopyText.js', [[".join('\\n\\n')", ".join('\\n\\n') + message.turn.items.filter(item=>item.type==='tool').map(item=>item.output||item.input).join('\\n')"]]]], 'message-copy-text', '', ['three text parts']],
  ['selection-disabled', [['src/message-selection.css', [[';-webkit-user-select:text;user-select:text', ';-webkit-user-select:none;user-select:none']]]], 'message-interaction', 'interaction: conv$', ['正文允许系统选字和长按呼出']],
  ['selection-click', [['src/useMessageSelection.js', [['event.preventDefault(); event.stopImmediatePropagation();', 'return;']]]], 'message-interaction', 'interaction: conv$', ['选区时点击不打开链接路径']],
  ['failed-copy-success', [['src/copyText.js', [["return failure(error?.name === 'NotAllowedError' ? '浏览器没有允许写入剪贴板' : '剪贴板暂时不可用');", "return { ok: true, message: '已复制' };"]]]], 'message-interaction', 'interaction: conv$', ['失败提示不是成功']],
  ['process-no-follow-recalculation', [['src/useMessageSelection.js', [['const processLayout = () => layout.current();', 'const processLayout = () => {};']]]], 'message-interaction', 'interaction: motion$', ['动画结束重新计算回底钮']],
  ['ignore-reduced-motion', [['src/ProcessGroup.jsx', [["matchMedia('(prefers-reduced-motion: reduce)').matches", 'false']]]], 'message-interaction', 'interaction: desktop$', ['减少动态没有中间帧']],
  ['replay-on-data', [['src/ProcessGroup.jsx', [['target === null || !root.current', '!root.current']]]], 'message-interaction', 'interaction: desktop$', ['新步骤不重播']],
  ['desktop-copy-button', [['src/MessageCopyButton.jsx', [['if (!text) return null;', "if (!text) return <button className=\"message-copy-button\">复制</button>;"]]]], 'message-interaction', 'interaction: desktop$', ['桌面不渲染复制图标']],
  ['literal-color', [['src/message-copy.css', [['color:var(--ink-soft)', 'color:#123456']]]], 'theme-contract', '', ['#123456']],
  ['missing-status-role', [['src/message-copy.css', [['font:var(--font-aux)/var(--line-aux) var(--ui);', '']]]], 'message-interaction', 'interaction: conv$', ['提示辅助字阶且占位不盖消息输入框']],
];
const results = [];
for (const [name, files, test, pattern, expected] of cases) {
  const dir = mkdtempSync(path.join(tmpdir(), 'mou366-mutation-')), clone = path.join(dir, 'desktop/renderer');
  cpSync(renderer, clone, { recursive: true });
  symlinkSync(path.join(renderer, '../../kit'), path.join(dir, 'kit'));
  symlinkSync(path.join(renderer, '../node_modules'), path.join(dir, 'desktop/node_modules'));
  symlinkSync(path.join(renderer, '../../node_modules'), path.join(dir, 'node_modules'));
  for (const [file, replacements] of files) {
    const target = path.join(clone, file); let text = readFileSync(target, 'utf8');
    for (const [from, to] of replacements) { if (text.split(from).length !== 2) throw Error(`${name}: target not unique`); text = text.replace(from, to); }
    writeFileSync(target, text);
  }
  const run = spawnSync(process.execPath, ['--test', ...(pattern ? ['--test-name-pattern=' + pattern] : []), path.join(clone, 'test', test + '.test.mjs')], { encoding: 'utf8', timeout: 110000, maxBuffer: 8 * 1024 * 1024 });
  const log = run.stdout + run.stderr; writeFileSync(path.join(output, name + '.log'), log);
  const killed = run.status !== 0 && !run.error && expected.every(text => log.includes(text));
  results.push({ name, killed, expected, status: run.status }); console.log(JSON.stringify(results.at(-1)));
  rmSync(dir, { recursive: true });
  if (!killed) break;
}
writeFileSync(path.join(output, 'summary.json'), JSON.stringify(results, null, 2));
if (results.length !== cases.length || results.some(item => !item.killed)) process.exitCode = 1;
