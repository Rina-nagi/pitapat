'use strict';

const fs = require('node:fs');
const path = require('node:path');
const MemoryRepository = require('./MemoryRepository');
const { indexFor } = require('./memory-vector-index');
const { keyFileFor } = require('./memory-vector-key');
const { pageLimit, decodeCursor, encodeCursor } = require('./list-page');
const normalizeText = require('../../kit/core/memory/normalizeText');
const contentHash = require('../../kit/core/memory/contentHash');
const missingQuoteSegments = require('../../kit/core/memory/quoteSegments');
const parseWordList = require('../../kit/core/memory/parseWordList');
const triageKeys = require('../../kit/core/memory/triageKeys');
const chatRatio = require('../../kit/core/memory/chatRatio');
const isCallable = require('../../kit/core/memory/isCallable');
const dice = require('../../kit/core/memory/dice');
const entryFieldError = require('../../kit/core/memory/entryFieldError');
const bonusFields = require('../../kit/core/memory/bonusFields');

const WORD_LIST_FILES = ['common-words-jieba.txt', 'common-words-companion.txt'];
const SIMILAR_THRESHOLD = 0.6;
const STATUS_CURRENT = 'current';
const STATUS_REVIEW = 'review';
const SOURCE_HAND = 'hand';
const SOURCE_IMPORT = 'import';
const KEY_COLUMNS = ['triggers', 'aliases', 'antiTriggers'];
// 预览用：事务里照常跑完，最后抛这个把整批回滚——同一段代码判，不另写一份「只判不写」。
const DRY_RUN = new Error('dry run');
const QUOTE_HINT = '几段原话之间用「 / 」隔开（斜杠两边留空格）。';
const DEMOTION_TEXT = {
  too_short: '太短',
  too_long: '太长',
  common_word: '是常用词',
  common_in_chat: '她平时说得太多',
};

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

const trimmed = (value) => (typeof value === 'string' ? value.trim() : value);
const emptyToNull = (value) => (value === '' ? null : value);
// 日期原样存（导入的老日期要保住原样），只有空值归 null；长度按原输入算，见 entryFieldError。
const literalDate = (value) => (value === undefined || value === null || value === '' ? null : value);

const INVALID_CURSOR = '这不是当前列表的分页游标，请从第一页开始读取。';

function memoryLookupIds({ ids, q, status, cursor, limit }) {
  const values = typeof ids === 'string' ? ids.split(',') : [];
  if (q !== undefined || status !== undefined || cursor !== undefined || limit !== undefined
      || !values.length || values.length > 8 || values.some(value => !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)))) {
    throw failure('invalid_request', '只能单独按编号取至多 8 条记忆。');
  }
  return [...new Set(values.map(Number))];
}

function linksOf(repository, row) {
  return (repository.bonusValues(row).links ?? []).map(link => link.to);
}

function relatedIds(repository, rows) {
  const ids = new Set(rows.map(row => row.id));
  const targets = new Set();
  for (const row of rows) {
    for (const to of linksOf(repository, row)) targets.add(to);
    const similar = /^similar:(\d+)$/.exec(row.review_reason);
    if (similar) targets.add(Number(similar[1]));
  }
  return [...targets].filter(id => !ids.has(id));
}

function entriesWithLiveLinks(repository, scope, rows) {
  const targets = new Set(rows.flatMap(row => linksOf(repository, row)));
  for (const row of rows) targets.delete(row.id);
  const liveIds = repository.liveIdsAmong(scope, targets);
  for (const row of rows) liveIds.add(row.id);
  return repository.entries(rows, liveIds);
}

// 一条记忆的读写口。写进来的东西先过字段、查重、原话、触发词体检，再决定写不写、写进去是
// current 还是 review；界面那四样（list / update / remove / approve）走同一份表和同一套判断。
class MemoryLibrary {
  listQuery(input) {
    if (input.ids !== undefined) return { ids: memoryLookupIds(input) };
    const { q, status, cursor, limit } = input;
    if ((status !== undefined && status !== STATUS_REVIEW)
        || (q !== undefined && (typeof q !== 'string' || [...q].length > 200))) {
      throw failure('invalid_request', '搜索词最多 200 字，状态只支持筛选待审。');
    }
    const position = cursor === undefined ? null : decodeCursor(cursor);
    if (cursor !== undefined && (!position || typeof position.at !== 'string'
        || !Number.isFinite(Date.parse(position.at)) || !Number.isSafeInteger(position.id) || position.id <= 0)) {
      throw failure('invalid_cursor', INVALID_CURSOR);
    }
    return { query: (q ?? '').trim().toLocaleLowerCase(), status, cursor: position, limit: pageLimit(limit) };
  }

  constructor({ store, archive, wordListDir, now, tokenFile, say }) {
    this.repository = new MemoryRepository(store);
    // 配了 key 才有一座台子；没给 tokenFile（测试、或者不碰向量的调用点）就没有。
    this.vectorIndex = tokenFile ? indexFor(store, keyFileFor(tokenFile), { say }) : null;
    this.archive = archive;
    this.wordListDir = wordListDir || path.join(__dirname, '..', '..', 'kit', 'core', 'memory');
    this.now = now || (() => new Date().toISOString());
  }

  write(scope, items, { source, dryRun = false } = {}) {
    if (source !== SOURCE_HAND && source !== SOURCE_IMPORT) {
      throw failure('invalid_source', 'source 只能是 hand 或 import。');
    }
    if (!Array.isArray(items)) throw failure('invalid_items', 'items 要是一个数组。');
    const words = this._wordList();
    const archive = this._readArchive(scope);
    const existing = this._existing(scope);
    const byHash = new Map(existing.map((entry) => [entry.hash, entry.id]));
    const results = [];
    try {
      this.repository.transaction(() => {
        for (const item of items) {
          results.push(this._writeOne(scope, item, { source, words, archive, existing, byHash }));
        }
        if (dryRun) throw DRY_RUN;
      });
    } catch (error) {
      if (error !== DRY_RUN) throw error;
    }
    if (!dryRun && this.vectorIndex) {
      this.vectorIndex.queue();
    }
    return results;
  }

  list(scope) {
    const rows = this.repository.all(scope);
    const liveIds = new Set(rows.map((row) => row.id));
    return rows.map((row) => this.repository.entry(row, liveIds));
  }

  listPage(scope, input) {
    const options = this.listQuery(input);
    if (options.ids) {
      const rows = this.repository.rowsByIds(scope, options.ids);
      return { entries: entriesWithLiveLinks(this.repository, scope, rows) };
    }
    const identity = { v: 1, workspace: scope.workspaceId, partition: scope.partition,
      q: options.query, status: options.status ?? null };
    if (options.cursor && Object.entries(identity).some(([key, value]) => options.cursor[key] !== value)) {
      throw failure('invalid_cursor', INVALID_CURSOR);
    }
    const batch = this.repository.page(scope, { ...options, limit: options.limit + 1 });
    const rows = batch.slice(0, options.limit);
    const last = rows.at(-1);
    const nextCursor = batch.length > options.limit
      ? encodeCursor({ ...identity, at: last.updated_at, id: last.id }) : null;
    const related = this.repository.rowsByIds(scope, relatedIds(this.repository, rows));
    const entries = entriesWithLiveLinks(this.repository, scope, [...rows, ...related]);
    return { entries: entries.slice(0, rows.length), related: entries.slice(rows.length), nextCursor,
      ...this.repository.pageCounts(scope, options) };
  }

  update(scope, id, patch) {
    const row = this.repository.get(id);
    if (!row || row.partition !== scope.partition || row.workspace_id !== scope.workspaceId) return null;
    const keys = this.repository.keysByKind(id);
    const fields = this._fieldsForUpdate(row, patch);
    const error = entryFieldError(fields);
    if (error) throw failure(error.code, this._fieldMessage(error));

    const bonus = bonusFields(patch ?? {}, {
      previous: this.repository.bonusValues(row),
      exists: (to) => to !== id && this.repository.inScope(to, scope),
    });
    if (bonus.error) throw failure(bonus.error.code, bonus.error.detail);
    if (bonus.missingLinks.length) {
      throw failure('link_target_missing', `「links」里指向 #${bonus.missingLinks.join('、#')} 的不在这个工作区的库里。`);
    }

    const hash = contentHash(fields.content);
    const existing = this._existing(scope, row.id);
    if (existing.some((other) => other.hash === hash)) {
      throw failure('duplicate', '已经有一条一字不差的记忆，请去改那一条。');
    }

    const keysChanged = KEY_COLUMNS.some((key) => patch?.[key] !== undefined);
    const quoteChanged = row.source === SOURCE_HAND
      && patch?.quote !== undefined && fields.quote !== row.quote;
    const archive = keysChanged || quoteChanged ? this._readArchive(scope) : null;

    let quoteChecked = !!row.quote_checked;
    if (quoteChanged) {
      quoteChecked = false;
      if (fields.quote) {
        const missing = missingQuoteSegments(fields.quote, archive.corpus);
        if (missing.length) throw failure('quote_not_found', `原话里找不到这几段：「${missing.join('」「')}」。${QUOTE_HINT}`);
        quoteChecked = true;
      }
    }

    let triage = { triggers: keys.trigger, aliases: keys.alias, antiTriggers: keys.anti, demoted: [] };
    if (keysChanged) {
      triage = triageKeys({
        fields: {
          triggers: patch.triggers !== undefined ? patch.triggers : keys.trigger,
          aliases: patch.aliases !== undefined ? patch.aliases : keys.alias,
          antiTriggers: patch.antiTriggers !== undefined ? patch.antiTriggers : keys.anti,
        },
        commonWords: this._wordList(),
        chat: archive.chat,
      });
      if (!triage.ok) throw failure(triage.code, `「${triage.column}」超过 20 个，请先删到 20 个以内。`);
    }

    const warnings = [];
    if (!isCallable({ triggers: triage.triggers, aliases: triage.aliases })) warnings.push({ code: 'not_callable' });
    const similar = this._mostSimilar(existing, normalizeText(fields.content));
    if (similar !== null) warnings.push({ code: 'similar', entryId: similar.id });

    const contentChanged = fields.content !== row.content;
    const timestamp = this.now();
    this.repository.transaction(() => {
      this.repository.update(id, { ...fields, ...this.repository.bonusColumns(bonus.fields),
        contentHash: hash, quoteChecked, updatedAt: timestamp });
      if (keysChanged) {
        this.repository.clearKeys(id);
        this.repository.insertKeys(id, [['trigger', triage.triggers], ['alias', triage.aliases], ['anti', triage.antiTriggers]]);
      }
    });
    if (contentChanged && this.vectorIndex) this.vectorIndex.queue();
    return { entry: this.repository.entry(this.repository.get(id), this.repository.liveIds(scope)), demoted: triage.demoted, warnings };
  }

  remove(scope, id) {
    const row = this.repository.get(id);
    if (!row || row.partition !== scope.partition || row.workspace_id !== scope.workspaceId) return false;
    return this.repository.remove(id) > 0;
  }

  approve(scope, id) {
    const row = this.repository.get(id);
    if (!row || row.partition !== scope.partition || row.workspace_id !== scope.workspaceId) return null;
    if (row.status !== STATUS_REVIEW) throw failure('not_in_review', '这条不在待审里。');
    this.repository.approve(id, this.now());
    return this.repository.entry(this.repository.get(id), this.repository.liveIds(scope));
  }

  // 换窗时按全库比例重扫：只降不升，一条一行交给调用方记日志；没降的回空数组。
  rescanTriggers(scope) {
    const archive = this._readArchive(scope);
    const rows = this.repository.all(scope)
      .filter((row) => row.status === STATUS_CURRENT || row.status === STATUS_REVIEW);
    const plan = chatRatio(archive.chat).plan(rows.map((row) => {
      const keys = this.repository.keysByKind(row.id);
      return { id: row.id, triggers: keys.trigger, aliases: keys.alias };
    }));
    if (!plan.length) return [];
    this.repository.transaction(() => {
      for (const item of plan) {
        const anti = this.repository.keysByKind(item.entryId).anti;
        this.repository.clearKeys(item.entryId);
        this.repository.insertKeys(item.entryId, [['trigger', item.triggers], ['alias', item.aliases], ['anti', anti]]);
      }
    });
    return plan.map((item) => ({ entryId: item.entryId, demoted: item.removed.length }));
  }

  _writeOne(scope, item, context) {
    const fields = this._fieldsFor(item);
    const error = entryFieldError(fields);
    if (error) return { rejected: true, code: error.code, detail: this._fieldMessage(error) };

    // 小机写的条目：连线目标不在这个工作区的库里就只丢那条连线，条目照收。
    const bonus = bonusFields(item, { exists: (to) => this.repository.inScope(to, scope) });
    if (bonus.error) return { rejected: true, ...bonus.error, missingLinks: undefined };

    const hash = contentHash(fields.content);
    const duplicateId = context.byHash.get(hash);
    if (duplicateId !== undefined) return { duplicate: true, id: duplicateId };

    let quoteChecked = false;
    if (context.source === SOURCE_HAND && fields.quote) {
      const missing = missingQuoteSegments(fields.quote, context.archive.corpus);
      if (missing.length) {
        return { rejected: true, code: 'quote_not_found', detail: `原话里找不到这几段：「${missing.join('」「')}」。${QUOTE_HINT}` };
      }
      quoteChecked = true;
    }

    const triage = triageKeys({
      fields: { triggers: item?.triggers, aliases: item?.aliases, antiTriggers: item?.antiTriggers },
      commonWords: context.words,
      chat: context.archive.chat,
    });
    if (!triage.ok) {
      return { rejected: true, code: triage.code, detail: `「${triage.column}」超过 20 个，请先删到 20 个以内。` };
    }
    const callable = isCallable({ triggers: triage.triggers, aliases: triage.aliases });
    if (!callable && context.source === SOURCE_HAND) {
      return { rejected: true, code: 'not_callable', detail: this._notCallableMessage(triage.demoted) };
    }

    const normalized = normalizeText(fields.content);
    const similar = this._mostSimilar(context.existing, normalized);
    if (similar !== null && context.source === SOURCE_HAND) {
      return {
        rejected: true, code: 'similar',
        detail: `这条跟已有的一条很像（#${similar.id}），请去改那一条。`,
        similarTo: similar.id, similarContent: similar.content,
      };
    }

    let reviewReason = null;
    if (!callable) reviewReason = 'not_callable';
    if (similar !== null) reviewReason = `similar:${similar.id}`;

    const timestamp = this.now();
    const id = this.repository.insert({
      partition: scope.partition,
      workspaceId: scope.workspaceId,
      content: fields.content,
      contentHash: hash,
      title: fields.title,
      focus: fields.focus,
      happenedAt: fields.happenedAt,
      type: fields.type,
      quote: fields.quote,
      quoteChecked,
      source: context.source,
      status: reviewReason ? STATUS_REVIEW : STATUS_CURRENT,
      reviewReason,
      ...this.repository.bonusColumns(bonus.fields),
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    this.repository.insertKeys(id, [['trigger', triage.triggers], ['alias', triage.aliases], ['anti', triage.antiTriggers]]);
    context.existing.push({ id, content: fields.content, hash, normalized });
    context.byHash.set(hash, id);
    return {
      inserted: true, id,
      status: reviewReason ? STATUS_REVIEW : STATUS_CURRENT,
      reviewReason,
      demoted: triage.demoted,
      ...(bonus.missingLinks.length ? { droppedLinks: bonus.missingLinks } : {}),
    };
  }

  _fieldsFor(item) {
    const read = (key) => {
      const value = item?.[key];
      return value === undefined ? null : emptyToNull(trimmed(value));
    };
    return {
      content: read('content'),
      title: read('title'),
      focus: read('focus'),
      happenedAt: literalDate(item?.happenedAt),
      type: read('type'),
      quote: read('quote'),
    };
  }

  _fieldsForUpdate(row, patch) {
    const read = (key, column) => {
      if (!patch || patch[key] === undefined) return row[column];
      if (patch[key] === null) return null;
      return emptyToNull(trimmed(patch[key]));
    };
    return {
      content: patch && patch.content !== undefined ? trimmed(patch.content) : row.content,
      title: read('title', 'title'),
      focus: read('focus', 'focus'),
      happenedAt: patch?.happenedAt === undefined ? row.happened_at : literalDate(patch.happenedAt),
      type: read('type', 'type'),
      quote: read('quote', 'quote'),
    };
  }

  _existing(scope, excludeId) {
    return this.repository.all(scope)
      .filter((row) => row.id !== excludeId)
      .map((row) => ({
        id: row.id,
        content: row.content,
        hash: row.content_hash,
        normalized: normalizeText(row.content),
      }));
  }

  _mostSimilar(existing, normalized) {
    let best = null;
    for (const other of existing) {
      const coefficient = dice(normalized, other.normalized);
      if (coefficient === null || coefficient < SIMILAR_THRESHOLD) continue;
      if (!best || coefficient > best.coefficient) {
        best = { id: other.id, content: other.content, coefficient };
      }
    }
    return best;
  }

  _wordList() {
    const words = new Set();
    for (const file of WORD_LIST_FILES) {
      let text;
      try {
        text = fs.readFileSync(path.join(this.wordListDir, file), 'utf8');
      } catch {
        throw failure('word_list_unavailable', '常用词表读不到，这次不能改记忆库。');
      }
      const parsed = parseWordList(text);
      if (!parsed.length) throw failure('word_list_unavailable', '常用词表是空的，这次不能改记忆库。');
      for (const word of parsed) words.add(word.toLowerCase());
    }
    return words;
  }

  _readArchive(scope) {
    let entries;
    try {
      if (scope.partition && this.archive.ready !== true) throw failure('archive_not_ready', '');
      entries = scope.partition ? this.archive.repository.entries(scope)
        : this.archive.exportFor({ workspace: scope.workspaceId });
    } catch (error) {
      if (error && error.code === 'archive_not_ready') {
        throw failure('archive_not_ready', '原话库还没从旧 archive 切换完成，现在不能写记忆。');
      }
      throw failure('archive_unavailable', '原话库没能读到，请稍后再试。');
    }
    if (!Array.isArray(entries)) throw failure('archive_unavailable', '原话库没能读到，请稍后再试。');
    const hers = entries.filter((entry) => entry.speaker === '她');
    return {
      corpus: entries.map((entry) => normalizeText(entry.content)),
      chat: { total: hers.length, texts: hers.map((entry) => entry.content) },
    };
  }

  _fieldMessage({ code, field }) {
    if (code === 'content_required') return '「content」必填，去首尾空白后要 1～2000 字。';
    if (code === 'invalid_field') return `「${field}」要是文本。`;
    return `「${field}」太长了。`;
  }

  _notCallableMessage(demoted) {
    const reasons = demoted
      .map((item) => `「${item.word}」${DEMOTION_TEXT[item.reason] || item.reason}`)
      .join('');
    return `${reasons ? `触发词都叫不出：${reasons}。` : '触发词都叫不出。'}`
      + '请换成她以后提起这件事会说的 2～4 个字，或加一个 6 个字以上（纯字母要 12 个以上）的别名。';
  }
}

module.exports = MemoryLibrary;