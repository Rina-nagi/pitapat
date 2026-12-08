'use strict';

const fs = require('node:fs');
const path = require('node:path');
const RecallSearch = require('./RecallSearch');

async function searchArchive(archive, term, { mine, windowId, open, page, home }) {
  if (!archive || !path.isAbsolute(archive)) {
    throw new Error('不在 mousecrew 窗口环境里，拿不到这个工作区的 archive 位置');
  }
  const empty = RecallSearch.emptyText(home);
  let stat;
  try { stat = fs.lstatSync(archive); }
  catch (error) {
    if (error.code === 'ENOENT') return empty;
    throw new Error(`读取 archive 失败：${error.code || error.message}`);
  }
  if (stat.isSymbolicLink()) stat = fs.statSync(archive);
  if (!stat.isFile()) throw new Error('工作区的 archive 不是文件');
  const isEmpty = stat.size === 0;
  const records = [{ path: archive, label: path.basename(archive), order: stat.mtimeMs }];
  if (!isEmpty && mine && !windowId) throw new Error('窗口没有给自己的 id，不能用 --mine');
  const mapLine = (line) => {
    let entry;
    try { entry = JSON.parse(line); } catch { return null; }
    if (!entry || typeof entry.content !== 'string'
        || typeof entry.at !== 'string' || typeof entry.speaker !== 'string') return null;
    if (mine && entry.windowId !== windowId) return null;
    return { text: entry.content,
      label: `${home && open !== null ? '家里这只鼠的 archive · ' : ''}${entry.at} · ${entry.speaker}${entry.source === '心跳' ? '（心跳）' : ''}` };
  };
  const output = await new RecallSearch().search(records, term, {
    open, page, mapLine,
    scopeText: home ? '搜了家里这只鼠的 archive。' : '搜了这个工作区的 archive。',
    commandFlags: mine ? ['--mine'] : [],
  });
  return isEmpty ? empty : output;
}

module.exports = searchArchive;
