// The only bash form the wash approval rule may auto-allow: the whole command is
// exactly `mkdir -p <one path>` — the path optionally wrapped in matching single or
// double quotes, and nothing else on the line. ONE LINE ONLY: after trimming, any
// `\r` or `\n` anywhere (inside quotes too) goes to the human — to the shell a
// newline is not word whitespace, it TERMINATES the command (`mkdir -p\n<path>`
// runs `<path>` as a second command), and a multi-line command can never be
// eyeballed safely on an approval card. Token separators are `[ \t]+` — never
// `\s`, which also matches LF, FF, VT and assorted Unicode spaces. An unquoted
// path accepts only common path characters: a separator glued straight to the
// path (`;pwd`, `&&x`, `|x`, `{a,b}`, `>`, `<`, `(`, `~`) must NOT parse as one
// argument — shell tokenizes on more than whitespace, and treating "no space" as
// "one token" lets a second command ride along inside the "path". Anything else
// comes back null and goes to the human. (Bare `mkdir` without -p is not matched:
// the directories already exist, so allowing a failing form buys nothing and a
// tighter pattern is safer.)
const MKDIR_P = /^mkdir[ \t]+-p[ \t]+(?:"([^"]*)"|'([^']*)'|([A-Za-z0-9_./@%+=:,-]+))[ \t]*$/;

module.exports = function mkdirPArg(command) {
  if (typeof command !== 'string') return null;
  const trimmed = command.trim();
  if (/[\r\n]/.test(trimmed)) return null;
  const match = MKDIR_P.exec(trimmed);
  if (!match) return null;
  const arg = match[1] ?? match[2] ?? match[3];
  if (!arg || /[$`\\]/.test(arg)) return null;
  return arg;
};
