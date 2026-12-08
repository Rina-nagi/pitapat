'use strict';

// compact-thread-log.js — 压缩时顺手归线：小机自写的压缩块真用上了，把「归线」节里
// 名字对上的行写进那条线的日志；对不上的在块文件里标「待认领」，换窗时收集交给
// 换窗分叉整理。归「小机的窗口」块。
//
// 边界：匹配只认那一次附上提示的名单（块 details 里的 threadNames 快照），
// ⛔ 拿名字去全库模糊找线；写线失败照样让压缩完成，只在后台日志留一行、不带正文。

const fs = require('node:fs');
const path = require('node:path');
const { compactBlocks } = require('./session-index');
const { threadSection } = require('./pi-handoff-content');
const { threadActor: threadActorFor } = require('./identity');

const UNCLAIMED_MARK = '（待认领）';
const THREADS_DIR = 'compact-threads';

// 名单文件：<workDir>/.mousecrew/compact-threads/<id>.json，后台写、小机自写
// 压缩时读。路在这一处和 runners/pi.js 的 compactThreadsFile 是同一份计算。
function threadsFile(workDir, id) {
  return path.join(path.resolve(workDir), '.mousecrew', THREADS_DIR, `${id}.json`);
}

// 「## 归线」节里的行：`线名｜一句` 或 `新：名字｜一句`，标过待认领的不再算。
function unclaimedLines(content) {
  if (typeof content !== 'string' || !content) return [];
  const lines = content.split('\n');
  const index = lines.findIndex(line => line.replace(/\r$/, '').trim() === '## 归线');
  if (index === -1) return [];
  const result = [];
  for (let i = index + 1; i < lines.length; i += 1) {
    const line = lines[i].replace(/\r$/, '');
    if (line.trim().startsWith('##')) break;
    if (!line.trim()) continue;
    result.push(line);
  }
  return result;
}

// 归线节里的行带它在文件里的行号——打标只能打在这一行，⛔ 全文 indexOf：
// 详情节照抄同一行字时会先命中引用，归线行没标上、换窗一条都收不到。
function threadEntryLines(content) {
  if (typeof content !== 'string' || !content) return [];
  const lines = content.split('\n');
  const head = lines.findIndex(line => line.replace(/\r$/, '').trim() === '## 归线');
  if (head === -1) return [];
  const result = [];
  for (let i = head + 1; i < lines.length; i += 1) {
    // 比对和写回都用原始行（CRLF 的 \r 留着），解析出来的名字/一句再去。
    const raw = lines[i];
    const line = raw.replace(/\r$/, '');
    if (line.trim().startsWith('##')) break;
    if (!line.trim() || line.includes(UNCLAIMED_MARK)) continue;
    const split = line.indexOf('｜');
    const name = (split === -1 ? line : line.slice(0, split)).trim();
    if (!name) continue;
    result.push({
      lineIndex: i,
      raw,
      name,
      note: (split === -1 ? '' : line.slice(split + 1)).trim(),
    });
  }
  return result;
}

function pendingLines(content) {
  return unclaimedLines(content).filter(line => line.includes(UNCLAIMED_MARK));
}

// 这一段会话所有压缩块里的待认领行，按块落下的先后排。
function collectPending(fsImpl, workDir, id, { sinceMs = null, untilMs = null } = {}) {
  const files = compactBlocks(fsImpl, workDir, id, { sinceMs, untilMs }).reverse();
  const rows = [];
  for (const item of files) {
    let content;
    try {
      content = fsImpl.readFileSync(item.file, 'utf8');
    } catch { continue; }
    for (const line of pendingLines(content)) {
      rows.push({ line: line.trim() });
    }
  }
  return rows;
}

// 把几个行号上的行标成待认领写回块文件：行尾加标记、mtime 拨回
// （归段按写块时刻算，打标不能把它挪到下一段）。只认行号上的那行原文，
// ⛔ 全文找同一串字。
function markUnclaimed(fsImpl, file, targets) {
  const stat = fsImpl.statSync(file);
  const lines = fsImpl.readFileSync(file, 'utf8').split('\n');
  let marked = 0;
  for (const { lineIndex, raw } of targets) {
    // raw 是归线节那行的原文（CRLF 也在），逐字对上才标——行动了宁可不标、
    // 留上面那行「没标全」的回执，不错标到别处。
    if (lines[lineIndex] !== raw) continue;
    lines[lineIndex] = `${raw.replace(/\r$/, '').trimEnd()} ${UNCLAIMED_MARK}${raw.endsWith('\r') ? '\r' : ''}`;
    marked += 1;
  }
  if (!marked) return 0;
  fsImpl.writeFileSync(file, lines.join('\n'), 'utf8');
  try {
    fsImpl.utimesSync(file, stat.atime, stat.mtime);
  } catch { /* 打标本身成了，拨不回时间不算失败 */ }
  return marked;
}

function createCompactThreadLog({
  workDir, id, cfg, fsImpl = fs, say = () => {}, threadActor = null,
  openThreadRows = null, writeLog = null, renderThreadSection = null,
}) {
  const file = threadsFile(workDir, id);
  const usable = cfg?.runner === 'pi' && cfg?.compactKind !== 'companion'
    && typeof openThreadRows === 'function' && typeof renderThreadSection === 'function';

  // 名单刷新：拉不到、拉空、陪伴窗 ⇒ 文件删掉，那次压缩的提示和没有名单一字不差。
  async function refresh() {
    if (!usable) return;
    try {
      const rows = await openThreadRows();
      const section = renderThreadSection(rows);
      if (!section) {
        try { fsImpl.rmSync(file, { force: true }); } catch {}
        return;
      }
      // 可匹配名单从「这次实际附上的名单」里抠，⛔ 从原始 rows：渲染会滤掉
      // 已完的线（长了也会截），名单里没有的名字不能对上线。同名两条照旧列、
      // 不进可匹配名单（只写名字算对不上）。
      const counts = new Map();
      for (const name of threadSectionNames(section)) {
        counts.set(name, (counts.get(name) || 0) + 1);
      }
      const names = [...counts.entries()].filter(([, count]) => count === 1).map(([name]) => name);
      fsImpl.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      fsImpl.writeFileSync(tmp, JSON.stringify({ names, prompt: section }), 'utf8');
      fsImpl.renameSync(tmp, file);
    } catch (error) {
      try { fsImpl.rmSync(file, { force: true }); } catch {}
      say('warn', `压缩名单没写成：${error.message}`, { agent: id });
    }
  }

  // 实际附上的名单里抠名字（`- <名字> · 主人 …`）。
  function threadSectionNames(sectionText) {
    return String(sectionText || '').split('\n')
      .map(line => {
        const match = line.trim().match(/^- (.+?) · 主人 /);
        return match ? match[1].trim() : '';
      })
      .filter(Boolean);
  }

  // 这一块真用上了：归线节逐行对名单；对上的写线，对不上的标待认领。
  async function apply({ compactFile, threadNames }) {
    if (typeof compactFile !== 'string' || !compactFile) return;
    let content;
    try {
      content = fsImpl.readFileSync(compactFile, 'utf8');
    } catch (error) {
      // ⛔ 静默返回：这条链上只有这里知道「这份块没归成线」，不留一行就
      // 永远没人知道。不带正文。
      say('warn', `压缩归线块读不到（${id}，${path.basename(compactFile)}，原因 ${error.code || error.message}）`, { agent: id });
      return;
    }
    const entries = threadEntryLines(content);
    if (!entries.length) return;
    const names = new Set(Array.isArray(threadNames) ? threadNames : []);
    const who = typeof threadActor === 'string' && threadActor ? threadActor : id;
    const pending = [];
    let written = 0;
    for (const item of entries) {
      const trimmedName = item.name.replace(/^新：/, '').trim();
      const isNew = item.name.startsWith('新：');
      if (!isNew && names.has(item.name) && typeof writeLog === 'function') {
        try {
          await writeLog(trimmedName, who, `压缩归线：${item.note}`);
          written += 1;
          continue;
        } catch (error) {
          say('warn', `压缩归线写线失败（${id}，${path.basename(compactFile)}，原因 ${error.code || error.message}）`, { agent: id });
        }
      }
      pending.push(item);
    }
    let unmatched = 0;
    try {
      unmatched = markUnclaimed(fsImpl, compactFile, pending);
      if (unmatched < pending.length) {
        say('warn', `压缩归线待认领没标全（${id}，${path.basename(compactFile)}，${pending.length - unmatched} 行原文对不上）`, { agent: id });
      }
    } catch (error) {
      say('warn', `压缩归线待认领没标上（${id}，${path.basename(compactFile)}，原因 ${error.code || error.message}）`, { agent: id });
    }
    if (unmatched || written) {
      say('info', `压缩归线：${id} ${path.basename(compactFile)} 写进 ${written} 行、${unmatched} 行待认领`, { agent: id });
    }
  }

  return { file, refresh, apply, collectPending: (opts) => collectPending(fsImpl, workDir, id, opts) };
}

// runtime 信号出口：turn:end 刷名单；compaction 收尾且块真用上了就写线。
// 挪出来是 agent-runtime 的行数在表上只许缩不许长。
function handleRuntimeSignal(compactThreads, signal) {
  if (!compactThreads || !signal) return;
  if (signal.type === 'turn:end') {
    compactThreads.refresh();
  } else if (signal.type === 'compaction' && signal.phase === 'end'
      && signal.ok && signal.compactFile) {
    compactThreads.apply({ compactFile: signal.compactFile, threadNames: signal.threadNames });
  }
}

// 整个后台共用一份线程列表：同时只一趟，落地（成或败）后五分钟内都回这一份。
// 每扇窗每次递话、每轮收尾都来要，名单却只在压缩那一刻用得上。
// 拉败了也算一份：回程堵的时候不连着重拉。
const THREAD_ROWS_TTL_MS = 5 * 60 * 1000;

function sharedThreadRows(read) {
  let trip = null;
  let settledAt = null;
  return () => {
    if (trip && (settledAt === null || Date.now() - settledAt < THREAD_ROWS_TTL_MS)) return trip;
    const current = Promise.resolve().then(read);
    trip = current;
    settledAt = null;
    const settle = () => { if (trip === current) settledAt = Date.now(); };
    current.then(settle, settle);
    return current;
  };
}

// routes 接线的那一小坨也收在这：名单从哪拉、写线走哪条路、署名用谁。
function createProvider({ sides, manager, logbook, fsImpl = fs }) {
  const openThreadRows = sharedThreadRows(() => sides.threads.openRows());
  return (cfg) => createCompactThreadLog({
    workDir: cfg.workDir, id: cfg.id, cfg, fsImpl,
    openThreadRows,
    writeLog: sides.threads.writeLog,
    renderThreadSection: threadSection,
    threadActor: threadActorFor(manager, cfg.id) || cfg.id,
    say: (level, message, extra) =>
      logbook?.append({ level, kind: 'compact-threads', text: message, ...(extra || {}) }),
  });
}

module.exports = {
  UNCLAIMED_MARK,
  threadsFile,
  unclaimedLines,
  threadEntryLines,
  pendingLines,
  collectPending,
  createCompactThreadLog,
  createProvider,
  handleRuntimeSignal,
};
