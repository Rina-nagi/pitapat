'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createFakeClaude } = require('./fake-claude-exe');

for (const ownedTree of [false, true]) {
  test(`fake launcher forwards stdin bytes unchanged (ownedTree=${ownedTree})`, async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-claude-stdin-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const source = `process.stdin.on('data', chunk => process.stdout.write(chunk));`;
    const { command } = createFakeClaude(directory, { source, ownedTree });
    const child = spawn(command, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    const output = [];
    const errors = [];
    child.stdout.on('data', chunk => output.push(chunk));
    child.stderr.on('data', chunk => errors.push(chunk));
    const closed = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    const input = Buffer.from([0x7b, 0x22, 0x74, 0x79, 0x22, 0x3a, 0x22, 0xe9, 0x9b, 0xaa, 0x22, 0x7d, 0x0a]);
    child.stdin.end(input);
    const result = await closed;
    assert.equal(result.code, 0, Buffer.concat(errors).toString('utf8'));
    assert.equal(result.signal, null);
    assert.deepEqual(Buffer.concat(output), input);
  });
}
