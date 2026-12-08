'use strict';

const HEADER_LINE = /^(处理到|档|仓|类型|修bug|外观)\s*[：:]/;
const RULING = /^\s*(?:\*\*|#+\s*)?C-(\d{3,})/;
const SHA = /^[0-9a-f]{7,40}$/i;
const TYPES = new Set(['修bug', '界面', '普通']);
const DELIVERY_KEYS = ['handled_to', 'tier', 'repos', 'types', 'bug', 'samples'];

const DELIVERY_REFRESH_HINT = [
  '这是刷新候选（换提交号），不是重新交审：带 commit_hash 和「为什么换」的 note；候选手续齐时这里只查提交号本身。',
  '确实要先放行时，在这条请求里带 force_reason 写清为什么。',
].join('\n');

const DELIVERY_ADVANCE_HINT = [
  '交审抬头改成 order_advance 的参数了，note 里只写正文。样例：',
  'order_advance({',
  '  id: "单号",',
  '  tier: "中",',
  '  types: ["普通"],',
  '  handled_to: "无",',
  '  repos: [{ name: "仓名", base: "1234567", head: "abcdef1", tree: "交付树路径" }],',
  '  note: "正文"',
  '})',
  '修 bug 类型带 bug: "输入 → 第一个被违反的边界 → 输出"；界面类型带 samples: "样张路径"；没有提交号、单也认不出仓时 repos 可以不带。确实要先放行时带 force_reason 写清为什么。',
].join('\n');

function formatRuling(number) {
  return `C-${String(number).padStart(3, '0')}`;
}

function rulingOf(detail) {
  const match = RULING.exec(String(detail ?? ''));
  if (!match) return null;
  const number = Number(match[1]);
  return { number, label: formatRuling(number) };
}

function dispatcherComment(log, dispatcher, sameMouse) {
  return log && log.action === 'comment'
    && (log.agent_name === dispatcher || sameMouse(log.agent_name, dispatcher));
}

function latestRuling(logs, dispatcher, sameMouse = (left, right) => left === right) {
  if (!dispatcher) return null;
  let max = null;
  for (const log of logs || []) {
    if (!dispatcherComment(log, dispatcher, sameMouse)) continue;
    const ruling = rulingOf(log.detail);
    if (ruling && (max === null || ruling.number > max)) max = ruling.number;
  }
  return max;
}

function localStamp(ts) {
  const value = new Date(`${String(ts).replace(' ', 'T')}Z`);
  if (Number.isNaN(value.getTime())) return String(ts);
  const pad = number => String(number).padStart(2, '0');
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())} ${pad(value.getHours())}:${pad(value.getMinutes())}:${pad(value.getSeconds())}`;
}

function rulingClash({ logs, detail, author, dispatcher, sameMouse = (left, right) => left === right }) {
  if (!dispatcher || !author || !dispatcherComment({ action: 'comment', agent_name: author }, dispatcher, sameMouse)) return null;
  const ruling = rulingOf(detail);
  if (!ruling) return null;
  const all = logs || [];
  const existing = all.find(log => dispatcherComment(log, dispatcher, sameMouse) && rulingOf(log.detail)?.number === ruling.number);
  if (!existing) return null;
  const suggested = formatRuling(Math.max(...all.filter(log => dispatcherComment(log, dispatcher, sameMouse))
    .map(log => rulingOf(log.detail)?.number || 0)) + 1);
  return {
    error: `${ruling.label} 这张单上已经有了：#${existing.id}（${localStamp(existing.ts)}）。先读那条；要另裁就用 ${suggested}`,
    existing: { id: existing.id, ts: localStamp(existing.ts), ruling: ruling.label },
  };
}

function readHeader(text) {
  const lines = String(text || '').split(/\r?\n/);
  let index = 0;
  while (index < lines.length && !lines[index].trim()) index += 1;
  const cells = [];
  for (; index < lines.length; index += 1) {
    const match = /^(\S+?)\s*[：:]\s*(.*)$/.exec(lines[index].trim());
    if (!match || !['处理到', '档', '仓', '类型', '修bug', '外观'].includes(match[1])) break;
    cells.push({ name: match[1], value: match[2].trim() });
  }
  return { cells };
}

function handwrittenHeader(note) {
  const lines = String(note || '').split(/\r?\n/);
  let index = 0;
  while (index < lines.length && !lines[index].trim()) index += 1;
  const first = (lines[index] || '').trim();
  const names = [];
  for (; index < lines.length; index += 1) {
    const match = HEADER_LINE.exec(lines[index].trim());
    if (!match) break;
    names.push(match[1]);
  }
  return names.length ? { first, names } : null;
}

function matchesPrefix(head, commit) {
  const length = Math.min(head.length, commit.length);
  return length >= 7 && head.slice(0, length).toLowerCase() === commit.slice(0, length).toLowerCase();
}

function checkHandledTo(delivery, { logs, dispatcher, sameMouse }, problems) {
  const latest = latestRuling(logs, dispatcher, sameMouse);
  const missing = !Object.hasOwn(delivery, 'handled_to')
    || typeof delivery.handled_to !== 'string' || !delivery.handled_to.trim();
  if (missing) {
    if (latest !== null) {
      problems.push({ line: 'handled_to', why: `单上有裁定了（最新 ${formatRuling(latest)}），handled_to 必带：写最新那个 C 号，后面可以接「；退回 B2」` });
      return { missing: true, value: '' };
    }
    return { missing: false, value: '无' };
  }
  const value = delivery.handled_to.trim();
  const numbers = [...value.matchAll(/C-(\d{3,})/g)].map(match => Number(match[1]));
  const wrote = numbers.length ? formatRuling(Math.max(...numbers)) : null;
  let valid = true;
  if (latest === null) {
    if (!value.startsWith('无')) {
      valid = false;
      problems.push({ line: 'handled_to', why: `单上还没有派单人的裁定，要以「无」开头${wrote ? `（你写的 ${wrote} 单上没有）` : ''}` });
    }
  } else if (!wrote) {
    valid = false;
    problems.push({ line: 'handled_to', why: `单上最新是 ${formatRuling(latest)}，handled_to 里没写 C 号` });
  } else if (Math.max(...numbers) !== latest) {
    valid = false;
    problems.push({ line: 'handled_to', why: `单上最新是 ${formatRuling(latest)}，你写的是 ${wrote}` });
  }
  return { missing: false, value: valid ? value : '' };
}

function checkTier(delivery, problems) {
  const tier = typeof delivery.tier === 'string' ? delivery.tier.trim() : '';
  if (!tier) {
    problems.push({ line: 'tier', why: '必带：写 轻 / 中 / 重 之一（照合同头上那一档）' });
    return null;
  }
  if (!['轻', '中', '重'].includes(tier)) {
    problems.push({ line: 'tier', why: `只能写 轻 / 中 / 重 之一，你写的是「${tier}」` });
    return null;
  }
  return tier;
}

function checkRepoEntry(entry, index, problems) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    problems.push({ line: 'repos', why: `第 ${index + 1} 项要是一个对象 { name, base, head, tree }` });
    return null;
  }
  const name = typeof entry.name === 'string' ? entry.name.trim() : '';
  const base = typeof entry.base === 'string' ? entry.base.trim() : '';
  const head = typeof entry.head === 'string' ? entry.head.trim() : '';
  const tree = typeof entry.tree === 'string' && entry.tree.trim() ? entry.tree.trim() : null;
  let bad = false;
  if (!name) {
    problems.push({ line: 'repos', why: `第 ${index + 1} 项缺 name（仓名）` });
    bad = true;
  }
  if (!SHA.test(base) && base !== '无') {
    problems.push({ line: 'repos', why: `第 ${index + 1} 项的 base 要写 7～40 位提交号，新仓没有 base 写「无」，你写的是「${base || '空'}」` });
    bad = true;
  }
  if (!SHA.test(head)) {
    problems.push({ line: 'repos', why: `第 ${index + 1} 项的 head 要写 7～40 位提交号，你写的是「${head || '空'}」` });
    bad = true;
  }
  return bad ? null : { name, base, head, tree };
}

function checkRepos(delivery, { commitHash, repoKnown }, problems) {
  const commit = String(commitHash || '').trim();
  if (delivery.repos === undefined) {
    if (repoKnown || commit) {
      problems.push({ line: 'repos', why: `${repoKnown ? '单上认得出仓' : '这次带了提交号'}，repos 必带：数组，每项 { name, base, head, tree }` });
    }
    return { required: repoKnown || Boolean(commit), valid: [] };
  }
  if (!Array.isArray(delivery.repos) || !delivery.repos.length) {
    problems.push({ line: 'repos', why: 'repos 要是数组，至少一项 { name, base, head, tree }' });
    return { required: true, valid: [] };
  }
  const valid = delivery.repos
    .map((entry, index) => checkRepoEntry(entry, index, problems))
    .filter(Boolean);
  if (!commit && repoKnown) {
    problems.push({ line: 'repos', why: '单上认得出仓，交审要带提交号（head 要和它对上）' });
  } else if (commit && valid.length && !valid.some(entry => matchesPrefix(entry.head, commit))) {
    problems.push({ line: 'repos', why: `head（${valid.map(entry => entry.head).join('、')}）和这次交的提交号 ${commit.slice(0, 12)} 对不上` });
  }
  return { required: true, valid };
}

function checkTypes(delivery, problems) {
  if (!Array.isArray(delivery.types) || !delivery.types.length) {
    problems.push({ line: 'types', why: '必带：数组，写 修bug / 界面 / 普通，前两个可以一起，普通单独' });
    return [];
  }
  const parts = delivery.types.map(type => String(type).trim());
  const bad = parts.filter(part => !TYPES.has(part));
  if (bad.length) {
    problems.push({ line: 'types', why: `认不出「${bad.join('、')}」（只能是 修bug / 界面 / 普通）` });
  }
  if (parts.includes('普通') && parts.length > 1) {
    problems.push({ line: 'types', why: '普通不和别的一起写' });
  }
  const dupes = parts.filter((part, index) => parts.indexOf(part) !== index);
  if (dupes.length) problems.push({ line: 'types', why: `「${dupes[0]}」写了两次` });
  return [...new Set(parts)].filter(part => TYPES.has(part));
}

function checkBug(delivery, types, problems) {
  const has = types.includes('修bug');
  const value = typeof delivery.bug === 'string' ? delivery.bug.trim() : '';
  if (has) {
    if (!value) {
      problems.push({ line: 'bug', why: 'types 里有修bug，bug 必带：「输入 → 第一个被违反的边界 → 输出」' });
      return null;
    }
    const arrows = (value.match(/→/g) || []).length;
    if (arrows !== 2) {
      problems.push({ line: 'bug', why: `要正好两个「→」：输入 → 第一个被违反的边界 → 输出（现在 ${arrows} 个）` });
      return null;
    }
    return value;
  }
  if (delivery.bug !== undefined) {
    problems.push({ line: 'bug', why: 'types 里没有修bug，bug 不许带' });
  }
  return null;
}

function checkSamples(delivery, types, problems) {
  const has = types.includes('界面');
  const value = typeof delivery.samples === 'string' ? delivery.samples.trim() : '';
  if (has) {
    if (!value) {
      problems.push({ line: 'samples', why: 'types 里有界面，samples 必带：交给人看的那张图的路径' });
      return null;
    }
    return value;
  }
  if (delivery.samples !== undefined) {
    problems.push({ line: 'samples', why: 'types 里没有界面，samples 不许带' });
  }
  return null;
}

function checkDelivery(delivery, note, options = {}) {
  const problems = [];
  const missing = delivery === undefined || delivery === null || typeof delivery !== 'object' || Array.isArray(delivery);
  if (missing) {
    problems.push({ line: 'delivery', why: '交审要带 delivery 参数（一个对象）：tier、types 必带，照 hint 里的样例填' });
  }
  const body = missing ? {} : delivery;
  if (!missing) {
    const unknown = Object.keys(body).filter(key => !DELIVERY_KEYS.includes(key));
    if (unknown.length) {
      problems.push({ line: 'delivery', why: `认不出参数「${unknown.join('、')}」（只认 ${DELIVERY_KEYS.join('、')}）` });
    }
  }
  const types = checkTypes(body, problems);
  const clean = {
    handled_to: checkHandledTo(body, options, problems),
    tier: checkTier(body, problems),
    types,
    repos: checkRepos(body, options, problems),
    bug: checkBug(body, types, problems),
    samples: checkSamples(body, types, problems),
  };
  return { problems, header: formatDeliveryHeader(clean) };
}

function checkDeliveryGate({ delivery, note, prepared, commitHash, logs, dispatcher, sameMouse, askProblems }) {
  const problems = [];
  const handwritten = handwrittenHeader(note);
  if (handwritten) {
    const params = { 处理到: 'handled_to', 档: 'tier', 仓: 'repos', 类型: 'types', 修bug: 'bug', 外观: 'samples' };
    const names = [...new Set(handwritten.names.map(name => params[name]))];
    problems.push({
      line: 'note',
      why: `抬头改成参数了，note 里只写正文：第一行「${handwritten.first.slice(0, 30)}」是手写抬头。这些格现在填这几个参数：${names.join('、')}`,
    });
  }
  const checked = checkDelivery(delivery, note, {
    commitHash, logs, dispatcher, sameMouse, repoKnown: prepared.repoKnown,
  });
  problems.push(...checked.problems, ...askProblems);
  return { problems, header: checked.header };
}

function formatDeliveryHeader(clean) {
  const lines = [];
  if (clean.handled_to.value) lines.push(`处理到：${clean.handled_to.value}`);
  if (clean.tier) lines.push(`档：${clean.tier}`);
  if (clean.repos.valid.length) {
    for (const repo of clean.repos.valid) {
      lines.push(`仓：${repo.name} ${repo.base}→${repo.head}${repo.tree ? ` · 交付树 ${repo.tree}` : ''}`);
    }
  } else if (!clean.repos.required) {
    lines.push('仓：无');
  }
  if (clean.types.length) lines.push(`类型：${clean.types.join('、')}`);
  const bugApplicable = clean.types.includes('修bug');
  if (!bugApplicable) lines.push('修bug：无');
  else if (clean.bug) lines.push(`修bug：${clean.bug}`);
  const samplesApplicable = clean.types.includes('界面');
  if (!samplesApplicable) lines.push('外观：无');
  else if (clean.samples) lines.push(`外观：未经人确认，样张在 ${clean.samples}`);
  return lines.join('\n');
}

module.exports = {
  DELIVERY_ADVANCE_HINT,
  DELIVERY_REFRESH_HINT,
  checkDelivery,
  checkDeliveryGate,
  formatDeliveryHeader,
  handwrittenHeader,
  latestRuling,
  rulingClash,
  rulingOf,
  readHeader,
};
