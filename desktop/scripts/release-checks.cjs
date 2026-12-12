const fs = require('node:fs');
const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');

const PUBLIC_REPOSITORY = 'Rina-nagi/pitapat';
const OUR_TITLES = version => [`Pitapat ${version}（没传完，别点发布）`, `Pitapat ${version}`];
const TRANSFER_MS = 60 * 60 * 1000;

class ReleaseStop extends Error {}

function stop(message) {
  throw new ReleaseStop(message);
}

function childEnv() {
  const env = { ...process.env };
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  return env;
}

function failed({ error, stdout, stderr, timeout, status }) {
  const timedOut = error.code === 'ETIMEDOUT' || (error.killed === true && error.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
  const said = String(stderr || '').trim();
  return { ok: false, stdout: String(stdout || '').trim(), status, timedOut,
    stderr: timedOut ? [said, `超过 ${timeout / 1000} 秒没跑完，被掐掉了`].filter(Boolean).join('\n') : said };
}

function command(name, args, { cwd, timeout = 120_000 } = {}) {
  try {
    const stdout = execFileSync(name, args, { cwd, env: childEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout });
    return { ok: true, stdout: stdout.trim() };
  } catch (error) {
    return failed({ error, stdout: error.stdout, stderr: error.stderr, timeout, status: error.status });
  }
}

function commandAsync(name, args, { cwd, timeout = 120_000 } = {}) {
  return new Promise(resolve => {
    execFile(name, args, { cwd, env: childEnv(), encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) resolve(failed({ error, stdout, stderr, timeout, status: error.code }));
      else resolve({ ok: true, stdout: String(stdout || '').trim() });
    });
  });
}

function readChangelog(root, version) {
  const file = path.join(root, 'CHANGELOG.md');
  if (!fs.existsSync(file)) return null;
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const heading = new RegExp(`^## ${version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s|$)`);
  const start = lines.findIndex(line => heading.test(line));
  if (start < 0) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex(line => line.startsWith('## '));
  return (end < 0 ? rest : rest.slice(0, end)).join('\n').trim();
}

function remoteTags(cwd) {
  const result = command('git', ['ls-remote', '--tags', 'origin'], { cwd });
  if (!result.ok) stop(`读不到私有仓的 tag：${result.stderr || result.stdout || 'git ls-remote 失败'}`);
  return result.stdout.split('\n').filter(Boolean).map(line => line.split('\t')[1].replace('refs/tags/', ''));
}

function releases(cwd) {
  const result = command('gh', ['release', 'list', '--repo', PUBLIC_REPOSITORY, '--limit', '200', '--json', 'tagName,name,isDraft,isPrerelease,publishedAt'], { cwd });
  if (!result.ok) stop(`读不到公开仓的 Release 清单：${result.stderr || result.stdout || 'gh release list 失败'}`);
  try {
    return JSON.parse(result.stdout || '[]');
  } catch {
    stop(`公开仓的 Release 清单不是 JSON：${result.stdout.slice(0, 200)}`);
  }
}

function versionsAbove(version, tag) {
  const parse = value => value.replace(/^v/, '').split('.').map(Number);
  const left = parse(version), right = parse(tag);
  for (let index = 0; index < 3; index += 1) {
    if ((left[index] ?? 0) !== (right[index] ?? 0)) return (left[index] ?? 0) > (right[index] ?? 0);
  }
  return false;
}

function checkWorkingCopy({ root, version }) {
  if (!path.isAbsolute(root)) stop(`读不到仓库根：${root}`);
  const status = command('git', ['status', '--porcelain'], { cwd: root });
  if (!status.ok) stop(`读不到工作区状态：${status.stderr || status.stdout}`);
  if (status.stdout) stop(`工作区不干净，先提交再发版：\n${status.stdout.split('\n').slice(0, 10).join('\n')}`);
  const head = command('git', ['rev-parse', 'HEAD'], { cwd: root });
  if (!head.ok) stop(`读不到本地的 HEAD：${head.stderr || head.stdout}`);
  const remote = command('git', ['ls-remote', 'origin', 'refs/heads/main'], { cwd: root });
  if (!remote.ok) stop(`读不到私有仓的 origin/main：${remote.stderr || remote.stdout}`);
  const remoteHead = remote.stdout.split(/\s+/)[0];
  if (remoteHead !== head.stdout) stop(`本地 HEAD ${head.stdout.slice(0, 8)} 不等于私有仓 origin/main ${remoteHead.slice(0, 8)}：先同步再发版`);
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  if (manifest.version !== version) stop(`版本对不上：要发 ${version}，根 package.json 是 ${manifest.version}`);
  return head.stdout;
}

function checkPublicRelease({ root, version }) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) stop(`版本要写成 1.2.3 这样：${version}`);
  const changelog = readChangelog(root, version);
  if (changelog === null) stop(`根 CHANGELOG.md 里没有以「## ${version}」开头的一节`);
  const publicTags = command('gh', ['api', `repos/${PUBLIC_REPOSITORY}/git/matching-refs/tags/v${version}`], { cwd: root });
  if (!publicTags.ok) stop(`读不到公开仓的 tag：${publicTags.stderr || publicTags.stdout || 'gh api 失败'}`);
  if (JSON.parse(publicTags.stdout || '[]').length) stop(`公开仓已经有 tag v${version}`);
  const list = releases(root);
  const existing = list.find(release => release.tagName === `v${version}`);
  if (existing && !existing.isDraft) stop(`公开仓已经有了 ${version} 的正式 Release（已经发布过），不动它`);
  if (existing && !OUR_TITLES(version).includes(existing.name)) stop(`公开仓有 v${version}，标题是「${existing.name}」，不是本命令写的那两种，不动它`);
  const published = list.filter(release => !release.isDraft);
  const unknown = published.filter(release => !/^v\d+\.\d+\.\d+$/.test(release.tagName));
  if (unknown.length) stop(`公开仓里有不认识的版本号 ${unknown.map(release => release.tagName).join('、')}：先确认再发版`);
  const above = published.filter(release => !versionsAbove(version, release.tagName));
  if (above.length) stop(`${version} 不高于公开仓最新的已发布版本 ${above.map(release => release.tagName).join('、')}`);
  return { changelog, draft: existing || null };
}

function checkRelease({ root, version, directory }) {
  if (!path.isAbsolute(directory)) stop(`发版目录要是绝对路径：${directory}`);
  const head = checkWorkingCopy({ root, version });
  const { changelog, draft } = checkPublicRelease({ root, version });
  const tags = remoteTags(root);
  if (!fs.existsSync(directory)) fs.mkdirSync(directory, { recursive: true });
  try {
    fs.accessSync(directory, fs.constants.W_OK);
  } catch (error) {
    stop(`发版目录写不进：${directory}（${error.message}）`);
  }
  return { head, changelog, draft, tags, directory };
}

module.exports = { ReleaseStop, checkRelease, command, commandAsync, PUBLIC_REPOSITORY, readChangelog, OUR_TITLES, TRANSFER_MS };