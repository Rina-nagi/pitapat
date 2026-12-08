'use strict';

// 一个词在她这批原话里占多少（比例线：库满 3000 句、占的比例超过 0.3%，「超过」才算），
// 以及按这个比例降触发词（超线的从 triggers 拿掉、加进 aliases，只降不升）。
// 比例线和算法只写在这一份；整批句子只小写一次，后面每个词都拿这份算。

const RATIO_MINIMUM_MESSAGES = 3000;
const RATIO_LIMIT = 0.003;
const MAX_ALIASES = 20;

// 吃她这批原话（chat.total / chat.texts），回 { total, ready, share(word), overLimit(word), plan(entries) }。
// plan 吃一包条目（id、triggers、aliases），回 [{ entryId, triggers, aliases, removed }]：
// 一个字都没降的条目不回；aliases 已满 20 就只拿掉不加；别名里已有同一个词（不分大小写）不重复加。
// 别的都不拦：写入时那套「短词不当别名」的口径是给新键判的，旧键重扫只按比例降。
module.exports = function chatRatio(chat) {
  const texts = (Array.isArray(chat?.texts) ? chat.texts : []).map((text) => String(text ?? '').toLowerCase());
  const total = Number(chat?.total) || 0;
  const ready = total >= RATIO_MINIMUM_MESSAGES;
  const share = (word) => (total ? texts.filter((text) => text.includes(String(word).toLowerCase())).length / total : 0);
  const overLimit = (word) => ready && share(word) > RATIO_LIMIT;

  const plan = (entries) => {
    if (!ready) return [];
    const plan_ = [];
    for (const entry of Array.isArray(entries) ? entries : []) {
      const triggers = Array.isArray(entry?.triggers) ? entry.triggers : [];
      const aliases = Array.isArray(entry?.aliases) ? entry.aliases : [];
      const lowered = new Set(aliases.map((word) => String(word).toLowerCase()));
      const next = [...aliases];
      const kept = [];
      const removed = [];
      for (const word of triggers) {
        if (!overLimit(word)) { kept.push(word); continue; }
        removed.push(word);
        const key = String(word).toLowerCase();
        if (lowered.has(key)) continue;
        if (next.length >= MAX_ALIASES) continue;
        next.push(word);
        lowered.add(key);
      }
      if (removed.length) plan_.push({ entryId: entry.id, triggers: kept, aliases: next, removed });
    }
    return plan_;
  };

  return { total, ready, share, overLimit, plan };
};