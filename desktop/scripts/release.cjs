const fs = require('node:fs');
const path = require('node:path');
const { checkRelease, command, commandAsync, PUBLIC_REPOSITORY, OUR_TITLES } = require('./release-checks.cjs');
const { collectMacPackage } = require('./release-mac.cjs');
const { collectServerPackage } = require('./release-server.cjs');
const { collectWindowsPackage } = require('./release-windows.cjs');
const { publishDraft } = require('./release-draft.cjs');

function fail(message) {
  process.exitCode = 1;
  console.error(`RELEASE_STOP ${message}`);
}

async function release(version, directory, { root = path.resolve(__dirname, '../..') } = {}) {
  const checked = checkRelease({ root, version, directory });
  const [macRun, windowsRun, serverRun] = await Promise.allSettled([
    collectMacPackage({ root, version, directory, head: checked.head, command, commandAsync }),
    collectWindowsPackage({ root, version, directory, head: checked.head, command, commandAsync }),
    collectServerPackage({ root, version, directory, head: checked.head, commandAsync }),
  ]);
  for (const run of [macRun, windowsRun, serverRun]) if (run.status === 'rejected') throw run.reason;
  const mac = macRun.value, windows = windowsRun.value, server = serverRun.value;
  const draft = publishDraft({ root, version, directory, head: checked.head, changelog: checked.changelog,
    existing: checked.draft, files: [...mac.files, ...windows.files, ...server.files], command, publicRepository: PUBLIC_REPOSITORY, ourTitles: OUR_TITLES(version) });
  console.log(`RELEASE_DRAFT_READY ${draft.url}`);
  console.log(`去这里点发布：${draft.url}`);
  return draft;
}

module.exports = release;

if (require.main === module) {
  if (process.argv.length !== 4) {
    console.error('Usage: npm --prefix desktop run release -- <版本> <发版目录（绝对路径）>');
    process.exitCode = 1;
  } else {
    release(...process.argv.slice(2)).catch(error => fail(error.message || error.stack));
  }
}