'use strict';

const fs = require('node:fs');
const path = require('node:path');

const FACTORY = 'test/fixtures/pi-fixture.js';
const PROCESS = /\.\s*say\s*=\s*(?:async\s+)?(?:(?:\([^)]*\)|[\w$]+)\s*=>|function(?:\s+[\w$]+)?\s*\([^)]*\))\s*(?:\{\s*(?:return\s+)?)?[\w$]+\s*\.\s*stdout\s*\.\s*write\s*\(\s*(?:`\$\{\s*)?JSON\s*\.\s*stringify\s*\(/g;
const SIGNAL = /\b_handleSignal\s*\(\s*\{/g;
const OBJECT_TOKEN = /(\/\/[^\r\n]*|\/\*[\s\S]*?\*\/)|'(?:\\[\s\S]|[^'\\])*'|"(?:\\[\s\S]|[^"\\])*"|`(?:\\[\s\S]|[^`\\])*`|[\w$]+|\S/g;
const TYPE_KEYS = new Set(['type', "'type'", '"type"']);
const SIGNAL_KIND = /^(['"])(?:delta|done|failure|tool|thinking)\1$/;
const DEBT = `cap 8
process test/routes-9.test.js 1
signal test/agent-runtime.test.js 5
signal test/logbook-intake.test.js 2`;

function readDebt(text) {
  const rows = text.trimEnd().split(/\r?\n/);
  const bad = (line, reason) => { throw new Error(`Pi 夹具旧账第 ${line} 行读坏：${reason}`); };
  const ceiling = /^cap (0|[1-9]\d*)$/.exec(rows[0]);
  if (!ceiling || !Number.isSafeInteger(Number(ceiling[1]))) bad(1, '缺有效上限');
  const limits = new Map();
  let total = 0;
  for (const [index, row] of rows.slice(1).entries()) {
    const line = index + 2;
    const entry = /^(process|signal) (test\/(?:[\w-]+\/)*[\w.-]+\.(?:js|cjs|mjs|ts|tsx|jsx)) ([1-9]\d*)$/.exec(row);
    if (!entry) bad(line, '应为种类、文件、次数');
    const [, kind, file, count] = entry;
    const key = `${kind} ${file}`;
    if (limits.has(key)) bad(line, '重复记账');
    total += Number(count);
    if (!Number.isSafeInteger(total) || total > Number(ceiling[1])) bad(line, '超过旧账总上限');
    limits.set(key, Number(count));
  }
  return limits;
}

function hasSignalType(source, offset) {
  let depth = 0;
  let property = [];
  for (const [token, comment] of source.slice(offset).matchAll(OBJECT_TOKEN)) {
    if (comment) continue;
    if (depth === 0 && (token === ',' || token === '}')) {
      const [key, colon, value] = property;
      if (property.length === 3 && TYPE_KEYS.has(key) && colon === ':' && SIGNAL_KIND.test(value)) return true;
      if (token === '}') return false;
      property = [];
      continue;
    }
    if (depth === 0 && property.length < 4) property.push(token);
    if (token === '(' || token === '[' || token === '{') depth++;
    if (token === ')' || token === ']' || token === '}') depth--;
  }
  return false;
}

function checkPiFixtures(sources, debt = DEBT) {
  const limits = readDebt(debt);
  const issues = [];
  for (const { file, source } of sources) {
    if (file === FACTORY) continue;
    for (const [kind, pattern] of [['process', PROCESS], ['signal', SIGNAL]]) {
      const limit = limits.get(`${kind} ${file}`) ?? 0;
      let count = 0;
      for (const match of source.matchAll(pattern)) {
        if (kind === 'signal' && !hasSignalType(source, match.index + match[0].length)) continue;
        if (++count <= limit) continue;
        const line = source.slice(0, match.index).split('\n').length;
        issues.push(`${file}:${line} 用 ${FACTORY}`);
      }
    }
  }
  return issues;
}

function* testSources(root, folder = 'test') {
  for (const entry of fs.readdirSync(path.join(root, folder), { withFileTypes: true })) {
    const file = `${folder}/${entry.name}`;
    if (entry.isDirectory()) yield* testSources(root, file);
    else if (/\.(?:js|cjs|mjs|ts|tsx|jsx)$/.test(file)) {
      yield { file, source: fs.readFileSync(path.join(root, file), 'utf8') };
    }
  }
}

module.exports = { checkPiFixtures, testSources };
