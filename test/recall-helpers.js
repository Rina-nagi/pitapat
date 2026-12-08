const { skip: SHELL_SKIP, spawnSyncInShell, shellSync } = require('./agent-shell');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const cleanupDirs = [];
const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'bin');
const COMMAND = path.join(BIN, 'mousecrew-recall');
const SCRIPT = path.join(BIN, 'mousecrew-recall.js');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-recall-'));
  cleanupDirs.push(root);
  const pi = path.join(root, 'pi');
  const claude = path.join(root, 'claude-project');
  fs.mkdirSync(pi);
  fs.mkdirSync(claude);
  return { root, pi, claude };
}

function records(...directories) {
  return JSON.stringify(directories.map(directory => ({ directory })));
}

function run(args, source, runtime = process.execPath, extraEnv = {}) {
  return spawnSyncInShell('mousecrew-recall', args, {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${BIN}${path.delimiter}${process.env.PATH || ''}`,
      MOUSECREW_RECALL_RUNTIME: runtime,
      MOUSECREW_RECALL_SCRIPT: SCRIPT,
      MOUSECREW_RECALL_RECORDS: source,
      ...extraEnv,
    },
  });
}

function runCommand(command, source, extraEnv = {}) {
  return shellSync(command, {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${BIN}${path.delimiter}${process.env.PATH || ''}`,
      MOUSECREW_RECALL_RUNTIME: process.execPath,
      MOUSECREW_RECALL_SCRIPT: SCRIPT,
      MOUSECREW_RECALL_RECORDS: source,
      ...extraEnv,
    },
  });
}

// A fixed day, so a test never depends on when its files happened to be written.
function modifiedOn(file, day) {
  const at = new Date(Date.UTC(2026, 0, day));
  fs.utimesSync(file, at, at);
}

function writeModifiedOn(file, text, day) {
  fs.writeFileSync(file, text);
  modifiedOn(file, day);
}

// The longest term that still gets paging commands, and every page in both directions:
// each test picks one path for the same walk; the assertions live here, once.
function pagingEdgeProof(target, pi) {
  // Pages are compared by content, so the text must never repeat: a seeded generator, not a pattern.
  const letters = (length, seed) => {
    let state = seed;
    return Array.from({ length }, () => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return 'abcdefghijklmnopqrstuvwxyz'[Math.floor(state / 2147483648 * 26)];
    }).join('');
  };
  const headMarker = 'HEAD-PROOF';
  const marker = 'LINE-END-PROOF';
  const termText = letters(3200, 37);
  const openPage = (file, head, tail, length, page = 0) => {
    const term = `Q${termText.slice(0, length - 1)}`;
    fs.writeFileSync(file, `${head}${term}${tail}\n`);
    const args = ['--open', '1', ...(page ? ['--page', String(page)] : []), term, file];
    const result = run(args, records(pi));
    assert.equal(result.status, 0, result.stderr);
    assert.ok(Array.from(result.stdout).length <= 6000);
    const context = result.stdout.split('\n\n')[1] || '';
    return {
      term, output: result.stdout,
      width: context.replace(/^…/, '').replace(/…$/, '').length,
      paging: /继续往(前|后)看：`/.test(result.stdout),
      tooLong: result.stdout.includes('完整翻页命令放不进 6000 字；换短一点的词或路径再搜。'),
    };
  };
  // The longest term that still gets paging commands: every page must stay readable there.
  let low = 1;
  let high = 3200;
  const looseHead = `${headMarker}${letters(3000, 11)}`;
  const looseTail = `${letters(3000, 23)}${marker}`;
  assert.equal(openPage(target, looseHead, looseTail, low).paging, true);
  assert.equal(openPage(target, looseHead, looseTail, high).tooLong, true);
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (openPage(target, looseHead, looseTail, middle).paging) low = middle; else high = middle;
  }
  const edge = openPage(target, looseHead, looseTail, low);
  assert.ok(edge.width >= 500, `page width at the paging edge was ${edge.width} for ${target}`);
  const beyond = openPage(target, looseHead, looseTail, high);
  assert.equal(beyond.paging, false);
  assert.equal(beyond.tooLong, true);

  // Pad the head so the untiled first page would hold only the head marker's
  // final 3 characters, and the tail symmetrically: paging in either direction
  // must still surface each marker whole.
  const padHead = ((3 - looseHead.length) % edge.width + edge.width) % edge.width;
  const padTail = ((3 - low - looseTail.length) % edge.width + edge.width) % edge.width;
  const head = `${headMarker}${letters(3000, 11)}${'z'.repeat(padHead)}`;
  const tail = `${letters(3000, 23)}${'z'.repeat(padTail)}${marker}`;
  const line = `${head}${edge.term}${tail}`;
  const seen = new Set();
  let reachedEnd = false;
  for (let page = 0; page < 40; page += 1) {
    const current = openPage(target, head, tail, low, page);
    const text = current.output.split('\n\n')[1].replace(/^…/, '').replace(/…$/, '');
    assert.ok(text.length >= 500 || !current.output.includes('继续往后看'),
      `page ${page} of ${target} is too narrow to continue`);
    assert.ok(line.includes(text) && !seen.has(text));
    seen.add(text);
    reachedEnd ||= text.endsWith(marker);
    if (!current.output.includes('继续往后看')) break;
  }
  assert.equal(reachedEnd, true, `forward paging must reach the end of the line (${target})`);
  let reachedStart = false;
  for (let page = -1; page > -40; page -= 1) {
    const current = openPage(target, head, tail, low, page);
    const text = current.output.split('\n\n')[1].replace(/^…/, '').replace(/…$/, '');
    assert.ok(text.length >= 500 || !current.output.includes('继续往前看'),
      `page ${page} of ${target} is too narrow to continue`);
    assert.ok(line.includes(text) && !seen.has(text));
    seen.add(text);
    reachedStart ||= text.startsWith(headMarker);
    if (!current.output.includes('继续往前看')) break;
  }
  assert.equal(reachedStart, true, `backward paging must reach the start of the line (${target})`);
}

// 每条测试文件自己登记一次：临时目录在那一份文件跑完时统一删。
function cleanupAfter(test) {
  test.after(() => {
    for (const dir of cleanupDirs) fs.rmSync(dir, { recursive: true, force: true });
  });
}

module.exports = {
  ROOT, BIN, COMMAND, SCRIPT, SHELL_SKIP,
  fixture, records, run, runCommand, modifiedOn, writeModifiedOn,
  pagingEdgeProof, cleanupAfter,
};
