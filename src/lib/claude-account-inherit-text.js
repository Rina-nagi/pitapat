'use strict';

const STATUS_TEXT = Object.freeze({
  selfModified: '这个号自己改过，没盖',
  selfDeleted: '这个号自己删了',
  selfOwned: '这个号自己有，没动',
  linked: '是链接，没拷',
});
const FAILURE_TEXT = Object.freeze({ EACCES: '没权限读', EPERM: '没权限写', ENOENT: '已经找不到了', EISDIR: '那边不是文件', ENOTDIR: '那边不是文件夹', ENOSPC: '盘满了', EROFS: '写不进去', ELOOP: '链接绕圈了' });
const PROJECT_PATH = /^projects\/([^/]+)\/memory\//;

function groupOf(relative) {
  const project = PROJECT_PATH.exec(relative);
  if (project) return { kind: 'project', name: project[1] };
  const [first] = relative.split('/');
  if (first === relative) return { kind: 'file', name: relative };
  return { kind: 'group', name: first === 'plugins' ? '插件' : first === 'skills' ? '技能' : first };
}

function describeWarning(outcomes) {
  const groups = new Map();
  const projects = new Map();
  for (const outcome of outcomes) {
    const group = groupOf(outcome.relative);
    const bucket = group.kind === 'project'
      ? (projects.has(group.name) ? projects.get(group.name) : projects.set(group.name, new Map()).get(group.name))
      : (groups.get(group.name) || groups.set(group.name, new Map()).get(group.name));
    const key = outcome.status === 'failed' ? `failed:${outcome.code}` : outcome.status;
    bucket.set(key, (bucket.get(key) || 0) + 1);
  }
  const sentences = [];
  for (const [name, bucket] of groups) {
    const text = describeBucket(bucket, name);
    if (text) sentences.push(text);
  }
  if (projects.size) {
    const merged = new Map();
    for (const bucket of projects.values()) {
      for (const [key, count] of bucket) merged.set(key, (merged.get(key) || 0) + count);
    }
    const text = describeBucket(merged, 'project', projects.size);
    if (text) sentences.push(text);
  }
  return sentences.join('；');
}

function describeBucket(bucket, name, projectCount = 0) {
  const parts = [];
  const failures = [...bucket].filter(([key]) => key.startsWith('failed:'));
  for (const [key, count] of bucket) {
    if (key.startsWith('failed:')) continue;
    const text = STATUS_TEXT[key];
    if (!text) continue;
    parts.push(count > 1 ? `${count} 份${text}` : text);
  }
  if (failures.length) {
    const total = failures.reduce((sum, [, count]) => sum + count, 0);
    parts.push(`${total} 份没拷成（${[...new Set(failures.map(([key]) => FAILURE_TEXT[key.slice(7)] || '写不进去'))].join('、')}）`);
  }
  if (!parts.length) return '';
  const subject = projectCount ? `${projectCount} 个项目的记忆里` : name;
  return `${subject}：${parts.join('，')}`;
}


module.exports = { describeWarning };
