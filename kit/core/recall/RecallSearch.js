const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const OUTPUT_LIMIT = 5999;
const SEARCH_AROUND = 250;
const OPEN_AROUND = 2000;
const OPEN_PAGE = 4000;
// Narrower pages would need thousands of steps to walk one line, so paging is offered only above this.
const MIN_OPEN_PAGE = 500;
const MAX_HITS = 8;

function characters(value) {
  return Array.from(value);
}

function characterLength(value) {
  return characters(value).length;
}

function clipped(value, limit) {
  const list = characters(String(value));
  return list.length <= limit ? list.join('') : `${list.slice(0, limit - 1).join('')}…`;
}

function clippedKeepingEnd(value, limit) {
  const list = characters(String(value));
  return list.length <= limit ? list.join('') : `…${list.slice(list.length - (limit - 1)).join('')}`;
}

function shellWord(value) {
  if (/^[\p{L}\p{N}._:/-]+$/u.test(value)) return value;
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function lineCut(text, column, length, around, page, pageWidth = null) {
  // Output budgets count characters (code points), so cutting counts them too: a UTF-16
  // slice gives an emoji-heavy page fewer characters than budgeted and can split a pair.
  const chars = Array.from(text);
  const at = Array.from(text.slice(0, column)).length;
  const span = Array.from(text.slice(column, column + length)).length;
  const width = pageWidth ?? span + (around * 2);
  let start;
  let end;
  const beforeWidth = Math.min(around, Math.max(0, width - span));
  let baseStart = Math.max(0, at - beforeWidth);
  let baseEnd = Math.min(chars.length, baseStart + width);
  if (baseEnd === chars.length) baseStart = Math.max(0, baseEnd - width);
  if (page < 0) {
    end = Math.max(0, baseStart + ((page + 1) * width));
    start = Math.max(0, end - width);
    // Anchor the leftmost page to the head: a boundary that lands inside the tail
    // of the line otherwise leaves a sliver page of a few characters.
    if (start === 0 && end > 0) end = Math.min(chars.length, width);
  } else if (page > 0) {
    start = Math.min(chars.length, baseEnd + ((page - 1) * width));
    end = Math.min(chars.length, start + width);
    if (start < end && end === chars.length) start = Math.max(0, end - width);
  } else {
    start = baseStart;
    end = baseEnd;
  }
  return { text: chars.slice(start, end).join(''), before: start > 0, after: end < chars.length };
}

function commandPaths(paths) {
  return paths.length === 0 ? '' : ` ${paths.map(shellWord).join(' ')}`;
}

function pageCommand(index, page, term, paths, flags = []) {
  const prefix = flags.length ? `${flags.join(' ')} ` : '';
  return `mousecrew-recall ${prefix}--open ${index} --page ${page} ${shellWord(term)}${commandPaths(paths)}`;
}

function joined(blocks) {
  return blocks.filter(block => block !== '').join('\n\n');
}

function fits(blocks) {
  return characterLength(joined(blocks)) <= OUTPUT_LIMIT;
}

function unreadNotice(unread, limit) {
  const lines = ['没读成的路径：'];
  let shown = 0;
  for (const item of unread) {
    const line = `- ${item.path}：${item.reason}`;
    const remaining = unread.length - shown - 1;
    const candidate = [...lines, line];
    if (remaining > 0) candidate.push(`- 还有 ${remaining} 个没读成`);
    if (characterLength(candidate.join('\n')) > limit) break;
    lines.push(line);
    shown += 1;
  }
  if (shown < unread.length) lines.push(`- 还有 ${unread.length - shown} 个没读成`);
  return lines.join('\n');
}

function scopeNotices(unread, limited, limit = 1600) {
  const notices = [];
  if (limited) {
    notices.push(`范围太大，只搜了最新的 ${limited.files} 份文件（${limited.bytes} 字节）；请缩小一点再搜。`);
  }
  if (unread.length > 0) {
    const used = characterLength(joined(notices));
    const separator = notices.length > 0 ? 2 : 0;
    notices.push(unreadNotice(unread, Math.max(40, limit - used - separator)));
  }
  return notices;
}

function messageLabel(hit) {
  return `${hit.ts} · ${hit.speaker}${hit.source === '心跳' ? '（心跳）' : ''}`;
}

function pageNotices(result) {
  const notices = [];
  if (result.scan) {
    const why = result.scan.reason === 'short' ? '词不到 3 个字' : '全文索引不可用';
    const until = result.scan.oldest ? `（到 ${result.scan.oldest}）` : '';
    notices.push(`${why}，这次只搜了最近 ${result.scan.rows} 条${until}。`);
  }
  if (result.indexing) notices.push('索引还在补，更早的可能没搜到。');
  return notices;
}

function contextBlock(before, text, after) {
  const raw = `${before ? '…' : ''}${text}${after ? '…' : ''}`;
  return raw || '（这一处没有可显示的文字）';
}

function openPageWidth(before, after) {
  let low = 1;
  let high = OPEN_PAGE;
  let best = 0;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = contextBlock(true, 'x'.repeat(middle), true);
    if (fits([...before, candidate, ...after])) {
      best = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return best;
}

class RecallSearch {
  static MAX_HITS = MAX_HITS;

  async search(records, term, {
    open = null,
    page = 0,
    paths = [],
    unread = [],
    limited = null,
    explicit = false,
    mapLine = null,
    scopeText = null,
    commandFlags = [],
  } = {}) {
    if (!Array.isArray(records)) throw new TypeError('记录清单必须是数组');
    if (typeof term !== 'string' || !term) throw new TypeError('没有给要找的词');
    if (open !== null && (!Number.isInteger(open) || open < 1)) {
      throw new TypeError('要打开的编号必须是从 1 开始的整数');
    }
    if (!Number.isInteger(page)) throw new TypeError('页码必须是整数');

    const needle = term.toLocaleLowerCase('en-US');
    const shown = [];
    let selected = null;
    let total = 0;
    let searched = 0;

    for (const record of records) {
      let input;
      try {
        input = fs.createReadStream(record.path, { encoding: 'utf8' });
        const lines = readline.createInterface({ input, crlfDelay: Infinity });
        let lineNumber = 0;
        let fileIndex = 0;
        for await (const line of lines) {
          lineNumber += 1;
          const mapped = mapLine ? mapLine(line, record) : { text: line };
          if (!mapped || typeof mapped.text !== 'string') continue;
          const haystack = mapped.text.toLocaleLowerCase('en-US');
          let column = haystack.indexOf(needle);
          while (column !== -1) {
            total += 1;
            fileIndex += 1;
            const hit = {
              index: total,
              fileIndex,
              file: clippedKeepingEnd(record.label || path.basename(record.path), 120),
              path: record.path,
              line: lineNumber,
              column,
              text: mapped.text,
              label: typeof mapped.label === 'string' ? mapped.label : null,
            };
            if (open === total) selected = hit;
            if (open === null && shown.length < MAX_HITS) shown.push(hit);
            column = haystack.indexOf(needle, column + Math.max(needle.length, 1));
          }
        }
        searched += 1;
      } catch (error) {
        if (error && error.code === 'ENOENT') continue;
        throw new Error(`读取记录 ${record.path} 失败：${error.code || error.message}`, { cause: error });
      } finally {
        if (input && !input.destroyed) input.destroy();
      }
    }

    const notices = scopeNotices(unread, limited);
    const result = open === null
      ? this._renderSearch(
        term, shown, total, searched, paths, explicit, notices, scopeText, commandFlags,
      )
      : this._renderOpen(
        term, selected, open, page, total, searched, paths, explicit, notices, scopeText,
        commandFlags,
      );
    if (characterLength(result) > OUTPUT_LIMIT) throw new Error('recall 输出超过 6000 字符');
    return result;
  }

  _renderSearch(term, hits, total, searched, paths, explicit, notices, scopeText, commandFlags) {
    const displayTerm = clipped(term, 100);
    const searchedText = scopeText
      || (explicit ? `搜了指定范围的 ${searched} 份文件。` : `搜了这一窗的 ${searched} 份记录。`);
    if (total === 0) {
      return [`没有命中「${displayTerm}」。${searchedText}`, ...notices].join('\n\n');
    }
    const output = [`「${displayTerm}」共 ${total} 处命中。${searchedText}`, ...notices];
    if (!explicit) {
      const flags = commandFlags.length ? `${commandFlags.join(' ')} ` : '';
      const command = `要多看某一处就敲：\`mousecrew-recall ${flags}--open <编号> ${shellWord(term)}\``;
      output.push(fits([...output, command])
        ? command
        : '搜索词太长，完整打开命令放不进 6000 字；请换一个短一点的词。');
    }
    let listed = 0;
    for (const hit of hits) {
      const cut = lineCut(hit.text, hit.column, term.length, SEARCH_AROUND, 0);
      const displayIndex = explicit ? hit.fileIndex : hit.index;
      const context = contextBlock(cut.before, cut.text, cut.after);
      const block = hit.label
        ? [`[${displayIndex}] ${hit.label} · ${context}`]
        : [`[${displayIndex}] ${hit.file} 第 ${hit.line} 行`, context];
      if (explicit) {
        block.push(`要多看这一处就敲：\`${pageCommand(hit.fileIndex, 0, term, [hit.path]).replace(' --page 0', '')}\``);
      }
      const remaining = total - listed - 1;
      const omission = remaining > 0 ? `还有 ${remaining} 处没列；请缩小范围或换个词。` : null;
      if (!fits([...output, block.join('\n'), ...(omission ? [omission] : [])])) break;
      output.push(block.join('\n'));
      listed += 1;
    }
    if (listed < total) {
      if (listed === 0 && explicit) {
        output.push('这一处的完整打开命令放不进 6000 字；请缩小范围或改用更短的路径。');
      }
      output.push(`还有 ${total - listed} 处没列；请缩小范围或换个词。`);
    }
    return joined(output);
  }

  _renderOpen(
    term, hit, open, page, total, searched, paths, explicit, notices, scopeText, commandFlags,
  ) {
    if (total === 0) {
      const searchedText = scopeText || (explicit
        ? `搜了指定范围的 ${searched} 份文件。`
        : `搜了这一窗的 ${searched} 份记录。`);
      return [`没有命中「${clipped(term, 100)}」。${searchedText}`, ...notices].join('\n\n');
    }
    if (!hit) return [`只有 ${total} 处命中，没有第 ${open} 处。`, ...notices].join('\n\n');
    const displayIndex = explicit ? hit.fileIndex : open;
    const commandIndex = explicit ? hit.fileIndex : open;
    const commandPathsForHit = explicit ? [hit.path] : paths;
    const header = hit.label
      ? `第 ${displayIndex} 处 · ${hit.label}`
      : `第 ${displayIndex} 处 · ${hit.file} 第 ${hit.line} 行`;
    return this._renderOpenAt(term, header, hit, page, commandIndex, commandPathsForHit, commandFlags, notices);
  }

  _renderOpenAt(term, header, hit, page, commandIndex, commandPathsForHit, commandFlags, notices) {
    const longestPage = `-${'9'.repeat(24)}`;
    const budgetOutput = [`${header} · 第 ${longestPage} 段`, ...notices];
    const budgetCommands = [
      `前面还有内容。继续往前看：\`${pageCommand(commandIndex, longestPage, term, commandPathsForHit, commandFlags)}\``,
      `后面还有内容。继续往后看：\`${pageCommand(commandIndex, longestPage, term, commandPathsForHit, commandFlags)}\``,
    ];
    const commandBudgetFits = fits([
      ...budgetOutput, contextBlock(true, 'x'.repeat(MIN_OPEN_PAGE), true), ...budgetCommands,
    ]);
    const fallback = '完整翻页命令放不进 6000 字；换短一点的词或路径再搜。';
    const pageWidth = openPageWidth(
      budgetOutput,
      commandBudgetFits ? budgetCommands : [fallback],
    );
    // Without room for paging commands only the hit's own page can be shown.
    const shownPage = commandBudgetFits ? page : 0;
    const cut = lineCut(hit.text, hit.column, term.length, OPEN_AROUND, shownPage, pageWidth);
    const output = [`${header}${shownPage === 0 ? '' : ` · 第 ${shownPage} 段`}`, ...notices];
    const commands = [];
    if (cut.before) {
      commands.push(`前面还有内容。继续往前看：\`${pageCommand(commandIndex, shownPage - 1, term, commandPathsForHit, commandFlags)}\``);
    }
    if (cut.after) {
      commands.push(`后面还有内容。继续往后看：\`${pageCommand(commandIndex, shownPage + 1, term, commandPathsForHit, commandFlags)}\``);
    }
    const completeCommands = commandBudgetFits ? commands : [fallback];
    const rawContext = contextBlock(cut.before, cut.text, cut.after);
    output.push(rawContext, ...completeCommands);
    return joined(output);
  }

  static emptyText(home) {
    return home ? '这只鼠在家里的 archive 还是空的' : '这个工作区的 archive 还是空的';
  }

  renderPage(term, result, { commandFlags = [], home = false } = {}) {
    if (result.empty) return RecallSearch.emptyText(home);
    const flags = commandFlags.length ? `${commandFlags.join(' ')} ` : '';
    const scope = home ? '搜了家里这只鼠的原话。' : '搜了这个工作区的原话。';
    const output = [result.hits.length
      ? `「${clipped(term, 100)}」这一页 ${result.hits.length} 条命中，从新到旧。${scope}`
      : `这一页没有命中「${clipped(term, 100)}」。${scope}`, ...pageNotices(result)];
    const tooLong = '搜索词太长，完整命令放不进 6000 字；请换一个短一点的词。';
    if (result.hits.length) {
      const open = `要多看某一条就敲：\`mousecrew-recall ${flags}--open <编号> ${shellWord(term)}\``;
      if (!fits([...output, open])) return joined([...output, tooLong]);
      output.push(open);
    }
    const older = cursor => (cursor
      ? `更早的接着搜：\`mousecrew-recall ${flags}--before ${cursor} ${shellWord(term)}\`` : '没有更早的了。');
    let listed = 0;
    for (const hit of result.hits) {
      const cut = lineCut(hit.text, hit.column, term.length, SEARCH_AROUND, 0);
      const block = `[${hit.id}] ${messageLabel(hit)} · ${contextBlock(cut.before, cut.text, cut.after)}`;
      if (!fits([...output, block, older(hit.cursor)])) break;
      output.push(block);
      listed += 1;
    }
    const last = older(listed === result.hits.length ? result.next : result.hits[listed - 1]?.cursor);
    output.push(listed === 0 && result.hits.length ? tooLong : last);
    return joined(output);
  }

  renderMessage(term, id, hit, { page = 0, commandFlags = [], home = false } = {}) {
    if (!hit) return `没有第 ${id} 条。`;
    if (hit.column < 0) return `第 ${id} 条里没有「${clipped(term, 100)}」。`;
    const header = `第 ${id} 条 · ${home ? '家里这只鼠的原话 · ' : ''}${messageLabel(hit)}`;
    return this._renderOpenAt(term, header, hit, page, id, [], commandFlags, []);
  }
}

module.exports = RecallSearch;
