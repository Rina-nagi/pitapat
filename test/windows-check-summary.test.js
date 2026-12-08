const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '..');
const fixtures = path.join(__dirname, 'fixtures/windows-check-summary');
const workflowFile = path.join(root, '.github/workflows/windows-check.yml');
const summarizeLane = require('../scripts/windows-check/summarize-lane.cjs');
const { phases, lanePhases } = require('../scripts/windows-check/plan.cjs');

const fixture = name => JSON.parse(fs.readFileSync(path.join(fixtures, name), 'utf8'));

function scratch(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'windows-check-summary-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function writeSummary(output, name, summary) {
  fs.mkdirSync(path.join(output, name), { recursive: true });
  fs.writeFileSync(path.join(output, name, 'summary.json'), JSON.stringify(summary, null, 2));
}

function judge(output, argv, lane = 'backend') {
  return summarizeLane({ lane, allPhases: phases, executed: lanePhases(lane), output, directory: path.join(output, 'summary'), argv });
}

function phaseOutput(t, rootTests) {
  const output = scratch(t);
  for (const entry of fixture('run-summary-local.json')) {
    if (!entry.skipped && entry.phase !== 'root-tests') writeSummary(output, `windows-${entry.phase}`, entry);
  }
  for (const entry of rootTests) if (entry !== null) writeSummary(output, `windows-root-tests-${entry.shard.split('/')[0]}`, { ...fixture('root-tests-green.json'), ...entry });
  return output;
}

function fiveShards() {
  return [1, 2, 3, 4, 5].map(index => ({ shard: `${index}/5` }));
}

test('本机布局照旧：逐段读 summary.json，没跑的那段标 skipped，红的一段照实红', t => {
  const expected = fixture('run-summary-local.json');
  const output = scratch(t);
  for (const entry of expected) if (!entry.skipped) writeSummary(output, entry.phase, entry);
  const summary = judge(output, []);
  assert.deepEqual(summary.results, expected);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(output, 'summary', 'run-summary.json'), 'utf8')), expected);
  assert.equal(summary.ok, false);
});

test('本机布局全绿时整条绿', t => {
  const output = scratch(t);
  for (const entry of fixture('run-summary-local.json')) {
    if (!entry.skipped) writeSummary(output, entry.phase, entry.phase === 'root-tests' ? fixture('root-tests-green.json') : entry);
  }
  const summary = judge(output, []);
  assert.equal(summary.ok, true);
  assert.equal(summary.results.filter(entry => entry.phase === 'root-tests').length, 1);
});

test('汇总从另一个目录读各台产物：根测试 5 条在根测试的位置、各带 shard、各按自己那份判', t => {
  const output = phaseOutput(t, fiveShards());
  const summary = judge(output, ['summary', '--artifacts', '5']);
  const named = summary.results.map(entry => (entry.shard ? `${entry.phase} ${entry.shard}` : entry.phase));
  assert.deepEqual(named, ['install-root', 'install-desktop', 'root-tests 1/5', 'root-tests 2/5', 'root-tests 3/5', 'root-tests 4/5', 'root-tests 5/5', 'build', 'backend', 'terminal', 'pi', 'renderer-tests']);
  const shards = summary.results.filter(entry => entry.phase === 'root-tests');
  assert.ok(shards.every(entry => entry.ok && entry.tests.complete === true && entry.tests.counts.failed === 0));
  assert.equal(summary.ok, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(output, 'summary', 'run-summary.json'), 'utf8')), summary.results);
});

test('少了一台：汇总红、点名缺第几份，别的台照自己的判', t => {
  const output = phaseOutput(t, fiveShards().filter(entry => entry.shard !== '3/5'));
  const summary = judge(output, ['summary', '--artifacts', '5']);
  const shards = summary.results.filter(entry => entry.phase === 'root-tests');
  assert.equal(shards.length, 5);
  assert.deepEqual(shards.map(entry => entry.ok), [true, true, false, true, true]);
  assert.match(shards[2].error, /3\/5/);
  assert.equal(shards[2].shard, '3/5');
  assert.equal(summary.ok, false);
  assert.match(summary.markdown, /root-tests 3\/5 \| FAIL/);
});

test('某台说的份数对不上：那一台红，并写出它说的份数', t => {
  const output = phaseOutput(t, fiveShards().map(entry => (entry.shard === '4/5' ? { shard: '4/4' } : entry)));
  const summary = judge(output, ['summary', '--artifacts', '5']);
  const shards = summary.results.filter(entry => entry.phase === 'root-tests');
  assert.deepEqual(shards.map(entry => entry.ok), [true, true, true, false, true]);
  assert.match(shards[3].error, /4\/4/);
  assert.equal(summary.ok, false);
});

test('某台自报 skipped 还报错份数：那一台红、点名第几份，整轮跟着红（对照：同一份不带 skipped 也红）', t => {
  const wrong = { shard: '4/4', skipped: true };
  const summary = judge(phaseOutput(t, fiveShards().map(entry => (entry.shard === '4/5' ? wrong : entry))), ['summary', '--artifacts', '5']);
  const shards = summary.results.filter(entry => entry.phase === 'root-tests');
  assert.deepEqual(shards.map(entry => entry.ok), [true, true, true, false, true]);
  assert.equal(shards[3].skipped, false);
  assert.match(shards[3].error, /4\/5/);
  assert.equal(summary.ok, false);
  assert.match(summary.markdown, /root-tests 4\/5 \| FAIL/);
  const withoutSkipped = judge(phaseOutput(t, fiveShards().map(entry => (entry.shard === '4/5' ? { shard: '4/4' } : entry))), ['summary', '--artifacts', '5']);
  assert.equal(withoutSkipped.ok, false);
});

test('某台的名单是空的（run.cjs 自己写 skipped）：那一条标 SKIPPED、整轮不因它红', t => {
  const output = phaseOutput(t, fiveShards().map(entry => (entry.shard === '2/5' ? { ...entry, skipped: true } : entry)));
  const summary = judge(output, ['summary', '--artifacts', '5']);
  const shards = summary.results.filter(entry => entry.phase === 'root-tests');
  assert.deepEqual(shards.map(entry => [entry.shard, Boolean(entry.skipped)]), [['1/5', false], ['2/5', true], ['3/5', false], ['4/5', false], ['5/5', false]]);
  assert.match(shards[1].reason, /no files to run/);
  assert.equal(summary.ok, true);
  assert.match(summary.markdown, /root-tests 2\/5 \| SKIPPED \(Root test shard 2\/5 has no files to run\)/);
});

test('只有一台（1/1）时 --artifacts 1 照一份判：绿就绿，缺产物照旧写那句', t => {
  const summary = judge(phaseOutput(t, [{ shard: '1/1' }]), ['summary', '--artifacts', '1']);
  const shards = summary.results.filter(entry => entry.phase === 'root-tests');
  assert.deepEqual(shards.map(entry => entry.shard), ['1/1']);
  assert.equal(summary.ok, true);
  const empty = judge(scratch(t), ['summary', '--artifacts', '1']);
  assert.equal(empty.ok, false);
  assert.match(empty.results.find(entry => entry.phase === 'root-tests').error, /Phase did not produce a summary/);
});

test('某台自己红：那一条红、带着它自己的失败文件，别的台照旧绿', t => {
  const red = fixture('root-tests-red.json');
  const output = phaseOutput(t, fiveShards().map(entry => (entry.shard === '2/5' ? { ...entry, ok: false, tests: red.tests } : entry)));
  const summary = judge(output, ['summary', '--artifacts', '5']);
  const shards = summary.results.filter(entry => entry.phase === 'root-tests');
  assert.deepEqual(shards.map(entry => entry.ok), [true, false, true, true, true]);
  assert.equal(shards[1].tests.complete, false);
  assert.ok(shards[1].tests.failedFileCount > 0);
  assert.equal(summary.ok, false);
});

test('一台都没传产物：照现在写「Phase did not produce a summary」，不拆成 5 条', t => {
  const output = phaseOutput(t, []);
  const summary = judge(output, ['summary', '--artifacts', '5']);
  const shards = summary.results.filter(entry => entry.phase === 'root-tests');
  assert.equal(shards.length, 1);
  assert.deepEqual(shards[0], { phase: 'root-tests', lane: 'backend', ok: false, error: 'Phase did not produce a summary' });
  assert.equal(summary.results.length, 8);
  assert.equal(summary.ok, false);
});

function nodeVersionPlaces(workflow) {
  return {
    literals: [...workflow.matchAll(/node-version:\s*['"]?(\d+\.\d+\.\d+)/g)].map(match => match[1]),
    shared: /^\s+WINDOWS_CHECK_NODE: '([^']+)'$/m.exec(workflow)?.[1] ?? null,
    references: (workflow.match(/node-version: \$\{\{ env\.WINDOWS_CHECK_NODE \}\}/g) || []).length,
  };
}

test('工作流的 node-version 只写一处字面量（Windows 测试机照它核版本），别的 job 都走同一个值', () => {
  const workflow = fs.readFileSync(workflowFile, 'utf8');
  const places = nodeVersionPlaces(workflow);
  assert.deepEqual(places.literals, ['22.19.0']);
  assert.equal(places.shared, places.literals[0]);
  assert.equal(places.references, (workflow.match(/uses: actions\/setup-node@/g) || []).length - 1);
  const duplicated = workflow.replace(/node-version: \$\{\{ env\.WINDOWS_CHECK_NODE \}\}\n/, "node-version: '22.19.0'\n");
  assert.notEqual(duplicated, workflow);
  assert.equal(nodeVersionPlaces(duplicated).literals.length, 2);
  const drifted = workflow.replace("WINDOWS_CHECK_NODE: '22.19.0'", "WINDOWS_CHECK_NODE: '22.20.0'");
  assert.notEqual(nodeVersionPlaces(drifted).shared, nodeVersionPlaces(drifted).literals[0]);
});

function jobBlock(workflow, name) {
  const parts = workflow.split(/^ {2}([\w-]+):$/m);
  const at = parts.indexOf(name);
  if (at < 0) throw new Error(`windows-check.yml has no ${name} job`);
  return parts[at + 1];
}

function shardPlaces(workflow) {
  const matrix = /^ {8}shard: (.+)$/m.exec(jobBlock(workflow, 'root-tests'));
  const judged = /summary --artifacts (.+)$/m.exec(jobBlock(workflow, 'report'));
  if (!matrix || !judged) throw new Error('windows-check.yml no longer declares `shard: ...` and `summary --artifacts <N>`');
  return { shards: matrix[1].trim(), judged: judged[1].trim() };
}

test('工作流：根测试片数由 shards 先按份数数出来，矩阵和汇总都读它；一台红不取消别的，汇总单独一台等全部 job', () => {
  const workflow = fs.readFileSync(workflowFile, 'utf8');
  const places = shardPlaces(workflow);
  assert.equal(places.shards, '${{ fromJSON(needs.shards.outputs.list) }}', '片数不写死在矩阵里');
  assert.equal(places.judged, '${{ needs.shards.outputs.count }}', '汇总等几份也读同一个数');
  const shards = jobBlock(workflow, 'shards');
  assert.match(shards, /^ {6}list: \$\{\{ steps\.count\.outputs\.list \}\}$/m);
  assert.match(shards, /^ {6}count: \$\{\{ steps\.count\.outputs\.count \}\}$/m);
  assert.match(shards, /^ {8}id: count\n {8}run: node scripts\/windows-check\/run\.cjs shards$/m);
  assert.match(shards, /persist-credentials: false/);
  const matrix = jobBlock(workflow, 'root-tests');
  const laneOf = block => /^ {6}WINDOWS_CHECK_LANE: (.+)$/m.exec(block)?.[1];
  assert.ok(laneOf(matrix));
  assert.equal(laneOf(shards), laneOf(matrix), '数片数那台和跑根测试那几台认同一条车道：点名单按车道校验，车道不同会把界面测试判成「这条车道不跑」');
  assert.match(matrix, /^ {4}needs: shards$/m);
  assert.match(matrix, /^ {6}fail-fast: false$/m);
  assert.match(matrix, /WINDOWS_CHECK_TEST_SHARD: \$\{\{ matrix\.shard \}\}\/\$\{\{ strategy\.job-total \}\}/);
  assert.match(matrix, /name: windows-root-tests-\$\{\{ matrix\.shard \}\}/);
  assert.match(matrix, /run\.cjs root-tests/);
  assert.match(matrix, /run\.cjs install-root/);
  assert.match(matrix, /run\.cjs install-desktop/);
  assert.doesNotMatch(matrix, /renderer-tests/);
  const report = jobBlock(workflow, 'report');
  assert.match(report, /^ {4}needs: \[check, shards, root-tests\]$/m);
  assert.match(report, /^ {4}if: \$\{\{ always\(\) \}\}$/m);
  assert.match(report, /download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093/);
  assert.doesNotMatch(jobBlock(workflow, 'check'), /root-tests/);
});

test('工作流里片数又写死成数字时这个检查会红', () => {
  const workflow = fs.readFileSync(workflowFile, 'utf8');
  const pinned = workflow.replace('shard: ${{ fromJSON(needs.shards.outputs.list) }}', 'shard: [1, 2, 3, 4, 5]');
  assert.notEqual(pinned, workflow);
  assert.notEqual(shardPlaces(pinned).shards, shardPlaces(workflow).shards);
  const judged = workflow.replace('summary --artifacts ${{ needs.shards.outputs.count }}', 'summary --artifacts 5');
  assert.notEqual(judged, workflow);
  assert.notEqual(shardPlaces(judged).judged, shardPlaces(workflow).judged);
  assert.throws(() => shardPlaces(workflow.replace('summary --artifacts ${{ needs.shards.outputs.count }}', 'run.cjs summary')), /summary --artifacts/);
  assert.doesNotMatch(jobBlock(workflow.replace('fail-fast: false', 'fail-fast: true'), 'root-tests'), /fail-fast: false/);
  assert.doesNotMatch(jobBlock(workflow.replace('needs: [check, shards, root-tests]', 'needs: [check, root-tests]'), 'report'), /needs: \[check, shards, root-tests\]/);
});
