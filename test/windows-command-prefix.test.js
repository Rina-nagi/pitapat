const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const WindowsCommand = require('../kit/core/background/WindowsCommand');
const { bash } = require('./agent-shell');

test('Windows command prefix keeps Bash syntax, lines, input, state and the existing BASH_ENV', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'windows-command-prefix-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.writeFileSync(path.join(directory, 'environment.sh'), 'printf startup >&2; export BEFORE=user; set -e;\n');
  const env = { ...process.env, HOME: directory, BASH_ENV: path.join(directory, 'environment.sh').replaceAll('\\', '/'), MOUSECREW_GROUP_FILE: path.join(directory, 'identity').replaceAll('\\', '/'), s: 'before-s', w: 'before-w' };
  const executable = process.platform === 'win32' ? bash : '/bin/bash';
  const inputs = [
    'printf "%s:%s:%s:%s:%s" "$?" "$LINENO" "$BEFORE" "$s:$w" "$-"',
    'printf "%s" "$LINENO"\nprintf ":%s" "$LINENO"',
    '{ printf grouped; } && printf ":logic"',
    "while IFS= read -r line; do printf '%s\\n' \"$line\"; done <<'END'\n中文\nEND",
    'IFS= read -r value; printf "%s" "$value"',
    'printf "%s" "$BASH_ENV"',
    '! true',
    '; printf nope',
    '&& printf nope',
  ];
  for (const command of inputs) {
    const original = spawnSync(executable, ['-e', '-c', command], { env, input: '中文 input\n', encoding: 'utf8', windowsHide: true, timeout: 5000 });
    const prefixed = spawnSync(executable, ['-e', '-c', new WindowsCommand(command).text], { env, input: '中文 input\n', encoding: 'utf8', windowsHide: true, timeout: 5000 });
    if (command === inputs[0]) {
      if (process.platform === 'win32') {
        assert.equal(original.stderr, 'startup', `BASH_ENV was not sourced: ${JSON.stringify(original.stdout)}`);
        assert.ok(original.stdout.includes(':user:before-s:before-w:'));
      }
      assert.match(original.stdout.split(':').at(-1), /e/);
    }
    assert.equal(original.status, command.startsWith(';') || command.startsWith('&&') ? 2 : command === '! true' ? 1 : 0, command);
    assert.equal(prefixed.status, original.status, command);
    assert.equal(prefixed.stdout, original.stdout, command);
    if (!command.startsWith(';') && !command.startsWith('&&')) assert.equal(prefixed.stderr, original.stderr, command);
    else {
      assert.equal(original.status, 2);
      const originalLine = original.stderr.match(/line (\d+): syntax error/);
      const prefixedLine = prefixed.stderr.match(/line (\d+): syntax error/);
      assert.ok(originalLine);
      assert.ok(prefixedLine);
      assert.equal(prefixedLine[1], originalLine[1]);
    }
  }
  const command = 'printf "%s" "$BASH_ENV"';
  for (const overrides of [
    { MOUSECREW_GROUP_FILE: path.join(directory, 'missing', 'identity').replaceAll('\\', '/') },
    { BASH_ENV: '$HOME/environment.sh' },
  ]) {
    const environment = { ...env, ...overrides };
    const original = spawnSync(executable, ['-e', '-c', command], { env: environment, encoding: 'utf8', windowsHide: true, timeout: 5000 });
    const prefixed = spawnSync(executable, ['-e', '-c', new WindowsCommand(command).text], { env: environment, encoding: 'utf8', windowsHide: true, timeout: 5000 });
    assert.equal(original.status, 0);
    assert.equal(prefixed.status, 0);
    assert.equal(original.stdout, environment.BASH_ENV);
    assert.equal(prefixed.stdout, original.stdout);
    assert.equal(prefixed.stderr, original.stderr);
  }
  t.diagnostic(`prefix length ${WindowsCommand.prefix.length}; Windows command limit ${WindowsCommand.maxLength}`);
  assert.equal(WindowsCommand.prefix.includes('\n'), false);
  assert.equal(WindowsCommand.maxLength, Math.floor((8000 - WindowsCommand.prefix.length) / 100) * 100);
  assert.doesNotThrow(() => new WindowsCommand('中'.repeat(WindowsCommand.maxLength)));
  assert.throws(() => new WindowsCommand('x'.repeat(WindowsCommand.maxLength + 1)), /长的写进脚本文件再跑/);
});
