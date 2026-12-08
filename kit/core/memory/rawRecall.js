'use strict';

// 原话兜底的挑词、DF 打分、截片段（纯判断）。只认调用方给的原话清单，不读库、不看窗口、不留状态。
// 挑法照 2026-11-18 挑词实验（methods.js 的 M4 / FUNC / STOP_A / segRuns(..., true)）原样抄：
// 停用表只用 STOP_A，⛔ 加 866 的常用词表（实验里加了召回低 4~6 点）。

const RATIO_COMMON = 800 / 30070;
const RATIO_RARE = 40 / 30070;
const COMMON_MIN = 30;
const RARE_MIN = 3;
const HALF_WINDOW = 90;
const THREE_HOURS = 3 * 60 * 60 * 1000;
const TIME_FLOOR = 0;

const FUNC = new Set([...'的了和与跟同是在有我你他她它们这那也都就还又很太把被给让对从到向往吗呢吧啊呀哦嘛啦么着过个一不没要会能想去来说看']);
const STOP_A = new Set(['什么', '怎么', '这个', '那个', '就是', '还是', '然后', '但是', '因为', '所以', '可以', '我们', '你们',
  '他们', '自己', '一个', '没有', '不是', '现在', '今天', '时候', '知道', '觉得', '感觉', '好像', '一下',
  '一点', '已经', '真的', '如果', '还有', '这样', '那样', '有点', '的话', '哈哈', '哈哈哈', '嘿嘿', '呜呜']);
const ONE_HAN = /^[぀-ヿ㐀-鿿]$/u;

const len = (text) => Array.from(text).length;

// 连续的单字汉字段并成一个词；遇到虚字先断开、虚字本身丢掉。
function runs(text, seg) {
  const out = [];
  let run = '';
  const flush = () => { if (run) out.push(run); run = ''; };
  for (const part of seg.segment(text)) {
    const word = part.segment.trim();
    if (!part.isWordLike || !word) { flush(); continue; }
    if (ONE_HAN.test(word)) {
      if (FUNC.has(word)) { flush(); continue; }
      run += word;
    } else {
      flush();
      out.push(word);
    }
  }
  flush();
  return out;
}

function termsOf(message, seg) {
  const terms = new Set();
  for (const word of runs(String(message).toLowerCase(), seg)) {
    const term = word.toLowerCase();
    if (len(term) < 2 || STOP_A.has(term) || /^\d+$/.test(term) || !/[\p{L}\p{N}]/u.test(term)) continue;
    terms.add(term);
  }
  return [...terms];
}

// 以 DF 最小的那个词为中心，前后各 90 个码点；连续空白并成一个空格，截了头 / 尾就在那头加「…」。
function snippetOf(content, word) {
  const chars = Array.from(content);
  const lower = content.toLowerCase();
  const hit = lower.indexOf(word);
  const center = hit < 0 ? 0 : Array.from(lower.slice(0, hit)).length;
  const from = Math.max(0, center - HALF_WINDOW);
  const to = Math.min(chars.length, center + len(word) + HALF_WINDOW);
  const text = chars.slice(from, to).join('').replace(/\s+/gu, ' ').trim();
  return `${from > 0 ? '…' : ''}${text}${to < chars.length ? '…' : ''}`;
}

// messages：调用方给的原话清单（messageId / at / speaker / content / lower / windowId），小写在读的时候算一次。
// 回按「分高的在前、同分新的在前」排好的候选；这扇窗最近 3 小时里的话和她这句本身在这里就剔掉。
function rawRecall({ message, messageId, messages, now, windowId }) {
  const seg = new Intl.Segmenter('zh', { granularity: 'word' });
  const terms = termsOf(message, seg);
  if (!terms.length) return [];
  const total = messages.length;
  const common = Math.max(RATIO_COMMON * total, COMMON_MIN);
  const rare = Math.max(RATIO_RARE * total, RARE_MIN);
  const df = new Map(terms.map((term) => [term, 0]));
  const hits = [];
  for (const row of messages) {
    const got = [];
    for (const term of terms) {
      if (!row.lower.includes(term)) continue;
      df.set(term, df.get(term) + 1);
      got.push(term);
    }
    if (got.length) hits.push([row, got]);
  }
  const floor = now - THREE_HOURS;
  const candidates = [];
  for (const [row, got] of hits) {
    if (row.messageId === messageId) continue;
    if (row.windowId === windowId && Date.parse(row.at) > floor) continue;
    const kept = got.filter((term) => df.get(term) < common);
    if (!kept.length) continue;
    if (!kept.some((term) => df.get(term) < rare) && kept.length < 2) continue;
    let score = TIME_FLOOR;
    let center = kept[0];
    for (const term of kept) {
      score += 1 / Math.log(2 + df.get(term));
      if (df.get(term) < df.get(center)
        || (df.get(term) === df.get(center) && row.lower.indexOf(term) < row.lower.indexOf(center))) center = term;
    }
    candidates.push({ messageId: row.messageId, at: row.at, speaker: row.speaker, channel: row.channel, score,
      snippet: snippetOf(row.content, center) });
  }
  candidates.sort((a, b) => b.score - a.score || (Date.parse(b.at) || TIME_FLOOR) - (Date.parse(a.at) || TIME_FLOOR)
    || b.messageId - a.messageId);
  return candidates;
}

module.exports = rawRecall;
