// macOS 上 `pgrep` 同时带 -f 和 -l 时，碰到改过进程标题的进程（pi 就是），会把整段
// 环境变量连钥匙一起打出来；这条命令一进鼠的工具输出，钥匙就进了模型上下文。所以在
// 执行之前打回，回的话里带怎么改。判法只有这一份，kit/pi/ 的扩展只做翻译。
// 同一条简单命令（按 | ; & 换行切开）里 pgrep 既带含 f 的选项又带含 l 的选项才算；
// heredoc 的正文是数据不是命令，按行剥掉不看；确实要这么写时命令里带 `# habit-ok` 放行。
const PGREP_FL = /\bpgrep\b(?=[^|;&\n]*\s-[A-Za-z]*f)(?=[^|;&\n]*\s-[A-Za-z]*l)[^|;&\n]*/;
const HEREDOC = /<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/;

const ADVICE = 'macOS 上 `pgrep` 带 -f 又带 -l 时，改过进程标题的进程会把整段环境变量连钥匙一起打出来。'
  + '只要进程号就 `pgrep -f <词>`；要看是谁，拿到进程号再 `ps -o pid=,lstart=,comm= -p <进程号>`。';

function withoutHeredocs(command) {
  const out = [];
  let end = null;
  for (const line of command.split('\n')) {
    if (end !== null) {
      if (line.trim() === end) end = null;
      continue;
    }
    out.push(line);
    const opener = HEREDOC.exec(line);
    if (opener) end = opener[1];
  }
  return out.join('\n');
}

module.exports = function pgrepFlBlockReason(command) {
  if (typeof command !== 'string') return null;
  if (command.includes('# habit-ok')) return null;
  const match = PGREP_FL.exec(withoutHeredocs(command));
  if (!match) return null;
  const segment = Array.from(match[0]).slice(0, 80).join('');
  return `\`${segment}\`：${ADVICE}（确实要这么写：命令里带 \`# habit-ok\`。）`;
};
