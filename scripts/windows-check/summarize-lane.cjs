const fs = require('node:fs');
const path = require('node:path');

function summaryOf(file) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
}

function artifactShards(argv) {
  const at = argv.indexOf('--artifacts');
  if (at < 0) return null;
  const value = Number(argv[at + 1]);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('summary --artifacts needs the number of root test shards: summary --artifacts <N>');
  return value;
}

function shardResults(lane, total, read) {
  const summaries = Array.from({ length: total }, (_, index) => read(`root-tests-${index + 1}`));
  if (summaries.every(summary => !summary)) return [{ phase: 'root-tests', lane, ok: false, error: 'Phase did not produce a summary' }];
  return summaries.map((summary, index) => {
    const shard = `${index + 1}/${total}`;
    if (!summary) return { phase: 'root-tests', lane, shard, ok: false, error: `Root test shard ${shard} did not produce a summary` };
    if (summary.shard !== shard) return { ...summary, lane, shard, skipped: false, ok: false, error: `Root test shard ${shard} reports shard ${summary.shard}` };
    if (summary.skipped === true) return { phase: 'root-tests', lane, shard, skipped: true, reason: `Root test shard ${shard} has no files to run` };
    return { ...summary, lane, shard, ok: summary.ok === true };
  });
}

function summarizeLane({ lane, allPhases, executed, output, directory, argv = [] }) {
  const shards = artifactShards(argv);
  const read = name => summaryOf(path.join(output, shards ? `windows-${name}` : name, 'summary.json'));
  const results = [];
  for (const name of [...new Set([...executed, ...allPhases])]) {
    if (name === 'root-tests' && shards) {
      results.push(...shardResults(lane, shards, read));
      continue;
    }
    const summary = read(name);
    if (summary) results.push({ lane, ...summary });
    else if (!executed.includes(name)) results.push({ phase: name, lane, skipped: true, reason: `${name} is not run on the ${lane} lane` });
    else results.push({ phase: name, lane, ok: false, error: 'Phase did not produce a summary' });
  }
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'run-summary.json'), JSON.stringify(results, null, 2));
  const rows = results.map(result => `| ${result.shard ? `${result.phase} ${result.shard}` : result.phase} | ${result.skipped ? `SKIPPED (${result.reason})` : result.ok ? 'PASS' : 'FAIL / could not start'} |`);
  const markdown = ['# Windows check', '', `Lane: ${lane}`, '', '| Phase | Result |', '|---|---|', ...rows].join('\n');
  return { results, markdown, ok: results.every(result => result.ok || result.skipped === true) };
}

module.exports = summarizeLane;