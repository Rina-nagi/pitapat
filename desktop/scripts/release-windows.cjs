const fs = require('node:fs');
const path = require('node:path');
const { TRANSFER_MS } = require('./release-checks.cjs');

const WORKFLOW = 'windows-package.yml';
const RUN_APPEARS_MS = 5 * 60 * 1000;
const RUN_POLL_MS = 10 * 1000;

function branchName(version) {
  return `windows-package/v${version}`;
}

function windowsFiles(version) {
  return [`Pitapat-${version}-win-x64.exe`, `Pitapat-${version}-win-x64.exe.blockmap`, 'latest.yml', 'result.json'];
}

function findFiles(directory, names) {
  const found = new Map();
  const walk = current => {
    if (!fs.existsSync(current)) return;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const file = path.join(current, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (names.includes(entry.name) && !found.has(entry.name)) found.set(entry.name, file);
    }
  };
  walk(directory);
  return found;
}

async function downloadRun({ root, directory, runId, version, head, commandAsync }) {
  const target = path.join(directory, 'windows');
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(target, { recursive: true });
  const download = await commandAsync('gh', ['run', 'download', String(runId), '--dir', target], { cwd: root, timeout: TRANSFER_MS });
  if (!download.ok) throw new Error(`Windows 工作流的产物下不回来：${download.stderr || download.stdout}`);
  const found = findFiles(target, windowsFiles(version));
  const missing = windowsFiles(version).filter(name => !found.has(name));
  if (missing.length) throw new Error(`Windows 产物缺了 ${missing.join('、')}（在 ${target}）`);
  const result = JSON.parse(fs.readFileSync(found.get('result.json'), 'utf8'));
  if (result.candidate !== head || result.version !== version) {
    throw new Error(`Windows 的 evidence/result.json 对不上：candidate=${result.candidate} version=${result.version}`);
  }
  return { directory: target, result, files: [found.get(`Pitapat-${version}-win-x64.exe`), found.get(`Pitapat-${version}-win-x64.exe.blockmap`),
    found.get('latest.yml')] };
}

function existingWindows(directory, version, head) {
  const target = path.join(directory, 'windows');
  const found = findFiles(target, windowsFiles(version));
  if (findFiles(target, windowsFiles(version)).size !== windowsFiles(version).length) return null;
  const result = JSON.parse(fs.readFileSync(found.get('result.json'), 'utf8'));
  if (result.candidate !== head || result.version !== version) return null;
  console.log(`WINDOWS_PACKAGE_REUSED ${target}`);
  return { directory: target, result, files: [found.get(`Pitapat-${version}-win-x64.exe`), found.get(`Pitapat-${version}-win-x64.exe.blockmap`),
    found.get('latest.yml')] };
}

function pushBranch({ root, version, head, command }) {
  const branch = branchName(version);
  const remote = command('git', ['ls-remote', 'origin', `refs/heads/${branch}`], { cwd: root });
  if (!remote.ok) throw new Error(`读不到私有仓分支 ${branch}：${remote.stderr || remote.stdout}`);
  const remoteHead = remote.stdout.split(/\s+/)[0] || '';
  if (remoteHead === head) return branch;
  if (remoteHead) throw new Error(`分支 ${branch} 已经推过，且远端是 ${remoteHead.slice(0, 8)}，不是这次要的 HEAD ${head.slice(0, 8)}：⛔ 不强推，停下说清`);
  const push = command('git', ['push', 'origin', `HEAD:refs/heads/${branch}`], { cwd: root });
  if (!push.ok) throw new Error(`推 windows-package 分支失败：${push.stderr || push.stdout}`);
  return branch;
}

function runFor({ root, branch, head, command }) {
  const list = command('gh', ['run', 'list', '--workflow', WORKFLOW, '--branch', branch, '--limit', '20',
    '--json', 'databaseId,headSha,status,conclusion,createdAt'], { cwd: root });
  if (!list.ok) throw new Error(`读不到工作流运行：${list.stderr || list.stdout}`);
  const runs = JSON.parse(list.stdout || '[]').filter(run => run.headSha === head)
    .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)));
  return runs;
}

async function runsOnceCreated({ root, branch, head, command }) {
  const deadline = Date.now() + RUN_APPEARS_MS;
  for (;;) {
    const runs = runFor({ root, branch, head, command });
    if (runs.length || Date.now() >= deadline) return runs;
    await new Promise(resolve => setTimeout(resolve, RUN_POLL_MS));
  }
}

async function waitForRun({ root, runId, command, commandAsync }) {
  const watch = await commandAsync('gh', ['run', 'watch', String(runId), '--exit-status', '--interval', '20'], { cwd: root, timeout: 3 * 60 * 60 * 1000 });
  if (watch.ok) return 'success';
  const view = command('gh', ['run', 'view', String(runId), '--json', 'status,conclusion'], { cwd: root });
  if (!view.ok) return 'unknown';
  const status = JSON.parse(view.stdout || '{}');
  return status.conclusion === 'success' ? 'success' : (status.conclusion || status.status || 'unknown');
}

async function collectWindowsPackage({ root, version, directory, head, command, commandAsync }) {
  const reuse = existingWindows(directory, version, head);
  if (reuse) return reuse;
  const branch = pushBranch({ root, version, head, command });
  const runs = await runsOnceCreated({ root, branch, head, command });
  let run = runs.find(entry => entry.status === 'completed' && entry.conclusion === 'success') || runs[0];
  if (!run) throw new Error(`分支 ${branch} 推上去 ${RUN_APPEARS_MS / 60000} 分钟了还没有 HEAD ${head.slice(0, 8)} 的工作流运行：工作流可能没起来（GitHub 额度？），停下不动`);
  if (run.status === 'completed' && run.conclusion !== 'success') {
    const rerun = command('gh', ['run', 'rerun', String(run.databaseId)], { cwd: root });
    if (!rerun.ok) throw new Error(`重跑工作流失败：${rerun.stderr || rerun.stdout}`);
    console.log(`WINDOWS_PACKAGE_RERUN ${run.databaseId}`);
  }
  if (!(run.status === 'completed' && run.conclusion === 'success')) {
    const outcome = await waitForRun({ root, runId: run.databaseId, command, commandAsync });
    if (outcome !== 'success') throw new Error(`Windows 工作流没成功（${outcome}），不建草稿；run ${run.databaseId}`);
  }
  return downloadRun({ root, directory, runId: run.databaseId, version, head, commandAsync });
}

module.exports = { collectWindowsPackage, branchName, windowsFiles, WORKFLOW };