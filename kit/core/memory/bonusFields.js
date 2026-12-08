'use strict';

// 记忆条目多出来的六个加成字段（话题、情绪三项、置信度、连线）：可以不填，填了就得是这里的
// 形状和范围。写入口、首页改条目、读出来给界面，三个地方都只问这一个文件——别的文件不该再有
// 第二份「多少字算太长」。
const TOPICS_MAX = 8;
const TOPIC_LENGTH = 30;
const LINKS_MAX = 8;
const LABEL_LENGTH = 20;
const WHY_LENGTH = 120;
// 情绪三项和置信度都是 0～1，valence 是唯一的双向：-1 到 1。
const RANGES = {
  valence: [-1, 1],
  arousal: [0, 1],
  tension: [0, 1],
  confidence: [0, 1],
};
const FIELDS = ['topics', 'valence', 'arousal', 'tension', 'confidence', 'links'];

const length = (value) => Array.from(value).length;
const invalid = (field, detail) => ({ code: 'invalid_bonus', field, detail });

function topicsProblem(value) {
  if (typeof value !== 'string') return invalid('topics', '「topics」里每个话题都要是文本。');
  const word = value.trim();
  if (length(word) < 1 || length(word) > TOPIC_LENGTH) {
    return invalid('topics', `「topics」里每个话题去首尾空白后要 1～${TOPIC_LENGTH} 字。`);
  }
  return null;
}

function topics(value) {
  if (!Array.isArray(value)) return { error: invalid('topics', '「topics」要是话题词的数组。') };
  if (value.length > TOPICS_MAX) return { error: invalid('topics', `「topics」最多 ${TOPICS_MAX} 个话题。`) };
  const words = [];
  for (const item of value) {
    const problem = topicsProblem(item);
    if (problem) return { error: problem };
    const word = item.trim();
    if (!words.includes(word)) words.push(word);
  }
  return { value: words };
}

function number(field, value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return { error: invalid(field, `「${field}」要是数。`) };
  }
  const [minimum, maximum] = RANGES[field];
  if (value < minimum || value > maximum) {
    return { error: invalid(field, `「${field}」要在 ${minimum} 到 ${maximum} 之间。`) };
  }
  return { value };
}

// 一条连线：to 是同工作区里另一条条目的编号，label 是界面上那行字，why 是为什么连。
function labelProblem(value) {
  if (typeof value !== 'string') return invalid('links', '「links」里的 label 要是文本。');
  if (length(value.trim()) > LABEL_LENGTH) return invalid('links', `「links」里的 label 最多 ${LABEL_LENGTH} 字。`);
  return null;
}

function whyProblem(value) {
  if (typeof value !== 'string') return invalid('links', '「links」里的 why 必填。');
  const words = length(value.trim());
  if (words < 1 || words > WHY_LENGTH) return invalid('links', `「links」里的 why 要 1～${WHY_LENGTH} 字。`);
  return null;
}

function oneLink(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { error: invalid('links', '「links」里每条连线都要写成 {to, label, why}。') };
  }
  if (!Number.isInteger(value.to) || value.to <= 0) {
    return { error: invalid('links', '「links」里每条连线都要有一个正整数 to（条目编号）。') };
  }
  if (value.label !== undefined && value.label !== null) {
    const labelBroken = labelProblem(value.label);
    if (labelBroken) return { error: labelBroken };
  }
  const missingWhy = whyProblem(value.why);
  if (missingWhy) return { error: missingWhy };
  const label = typeof value.label === 'string' && value.label.trim() ? value.label.trim() : null;
  return { value: { to: value.to, label, why: value.why.trim() } };
}

function links(value) {
  if (!Array.isArray(value)) return { error: invalid('links', '「links」要是连线的数组。') };
  if (value.length > LINKS_MAX) return { error: invalid('links', `「links」最多 ${LINKS_MAX} 条连线。`) };
  const items = [];
  for (const item of value) {
    const checked = oneLink(item);
    if (checked.error) return { error: checked.error };
    if (!items.some((kept) => kept.to === checked.value.to)) items.push(checked.value);
  }
  return { value: items };
}

// 六个字段各自的检查：不填的（undefined / null）不管，别的按字段归一。
function normalize(field, value) {
  if (!FIELDS.includes(field)) throw new Error(`unknown bonus field ${field}`);
  if (RANGES[field]) return number(field, value);
  return field === 'topics' ? topics(value) : links(value);
}

// 一条条目的六个加成字段最后是什么：写入口给整条，首页改条目给 patch 加原来的值。
// 没传的用原来的（没有就是 null），传 null 清掉，传了的归一。
// `previous` 是库里原来那六个值（空数组 / null），`exists` 判一条连线指到的条目还在不在本工作区。
// 不在的连线不进结果（写入口丢这条、首页改条目回 400，由调用方决定），在 `missingLinks` 里说出来。
function bonusFields(item, { previous = null, exists = () => true } = {}) {
  const fields = {};
  for (const field of FIELDS) {
    const value = item?.[field];
    if (value === undefined) { fields[field] = previous?.[field] ?? null; continue; }
    if (value === null) { fields[field] = null; continue; }
    const checked = normalize(field, value);
    if (checked.error) return { fields: null, missingLinks: [], error: checked.error };
    fields[field] = checked.value;
  }
  // 只查这次传进来的连线：没传 links 的时候，库里原来指向已删条目的连线原样留着。
  if (item?.links === undefined || item.links === null || fields.links === null) {
    return { fields, missingLinks: [], error: null };
  }
  const kept = fields.links.filter((link) => exists(link.to));
  const missingLinks = fields.links.filter((link) => !kept.includes(link)).map((link) => link.to);
  return { fields: { ...fields, links: kept }, missingLinks, error: null };
}

module.exports = bonusFields;