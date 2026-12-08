'use strict';

const path = require('node:path');
const { COMPACT_KIND, modeDescription } = require('./window-validation');
const { memorySwitches } = require('./workspace-validation');

const SEAT = path.resolve(__dirname, '../../kit/seat');

const work = Object.freeze({
  name: 'work', skill: 'mousecrew-compact-work', role: 'opening',
  validation: 'work-sections', threadTools: true, pendingLines: true, titleSource: true,
});
const companion = Object.freeze({
  name: 'companion', skill: 'mousecrew-compact-companion', role: 'opening',
  validation: 'text', threadTools: false, pendingLines: false, titleSource: false,
});
const companionWork = Object.freeze({ ...work, role: 'pointer' });

const entries = Object.freeze({
  name: 'entries', skill: 'mousecrew-memory-entries', role: 'entries',
  validation: 'text', threadTools: false, pendingLines: false, titleSource: false,
});

// 上下文快满时写哪一份：skill 那份 ＋ 后面接的正文文件（可空）、要不要「手上的事·详情」。
// 不要详情时只多一个键，要的两种跟今天一字不差。
function selfCompaction(skill, detailsFile = null, details = true) {
  return Object.freeze({
    skillPath: path.join(SEAT, 'skills', skill, 'SKILL.md'),
    ...(detailsFile ? { detailsPath: path.join(SEAT, detailsFile) } : {}),
    ...(details ? {} : { requireDetails: false }),
  });
}

const MODES = Object.freeze({
  [COMPACT_KIND.WORK]: Object.freeze({
    products: Object.freeze([work]),
    compaction: selfCompaction('mousecrew-compact'),
  }),
  [COMPACT_KIND.COMPANION]: Object.freeze({
    products: Object.freeze([companion, entries]),
    compaction: selfCompaction('mousecrew-compact-companion', null, false),
  }),
  [COMPACT_KIND.MIXED]: Object.freeze({
    products: Object.freeze([companion, companionWork, entries]),
    compaction: selfCompaction('mousecrew-compact-companion', 'compact-details-work-companion.md'),
  }),
});

function modeFor(mode) {
  if (!Object.hasOwn(MODES, mode)) throw new TypeError(`compactKind must be ${modeDescription}`);
  return MODES[mode];
}

function productsFor(mode) {
  return modeFor(mode).products;
}

// 记忆库关着的工作区换窗不写条目：条目那份不出（预写也不写），写好的不入库、不重扫。
function productsForWindow(config) {
  const products = productsFor(config.compactKind);
  if (memorySwitches(config.memory).library) return products;
  return products.filter((product) => product.role !== 'entries');
}

function selfCompactionFor(mode) {
  return modeFor(mode).compaction;
}

module.exports = { productsFor, productsForWindow, selfCompactionFor };