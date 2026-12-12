'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { ACP_PROVIDERS } = require('../../../kit/acp-providers.mjs');
const { ancestorMemoryExcludes, canonicalDirectory } = require('./claude-memory-excludes');
const { isMainAgentWorkspace } = require('./main-agent-workspace');
const { COMPACT_KIND, isHandoffMode, modeDescription } = require('../window-validation');
const {
  APP_DOCS, DOC_FILES, MAIN_AGENT_SWITCH, isAppCopy, mainAgentIncluded,
} = require('../workspace-docs');

const SEAT_DIR = path.resolve(__dirname, '../../../kit/seat');
const OPENING_LINE = path.join(SEAT_DIR, 'opening-line.md');
const COMMON_HABITS = path.join(SEAT_DIR, 'common-habits.md');
const HARNESS_MANUAL = path.join(SEAT_DIR, 'harness-manual.md');
const MANUAL_DIR = path.join(SEAT_DIR, 'manual');
const SKILLS_DIR = path.join(SEAT_DIR, 'skills');
// 目录最后说接在后面的就是这几份，按这个顺序接在常驻那份之后。
const ATTACHED_NOTE = path.join(SEAT_DIR, 'attached-note.md');
const EMBEDDED_MANUAL = [
  'crew-board.md', 'threads.md', 'windows.md', 'meeting.md', 'coding.md', 'delivery.md', 'pi-edits.md',
].map((name) => path.join(MANUAL_DIR, name));
// 哪种交接模式接哪几份：只在这一张表里写。陪伴、工作+陪伴只留常驻那份和目录，用到再读。
const MANUAL_BY_MODE = {
  [COMPACT_KIND.WORK]: [ATTACHED_NOTE, ...EMBEDDED_MANUAL],
  [COMPACT_KIND.COMPANION]: [],
  [COMPACT_KIND.MIXED]: [],
};
// 哪种交接模式紧跟在人格后面接哪几份：也只在这一张表里写。这几份带说明书路径，过 renderManual。
const WORK_COMPANION_NOTE = path.join(SEAT_DIR, 'work-companion-note.md');
const LEAD_BY_MODE = {
  [COMPACT_KIND.WORK]: [],
  [COMPACT_KIND.COMPANION]: [],
  [COMPACT_KIND.MIXED]: [WORK_COMPANION_NOTE],
};
const BASE_PROMPT = APP_DOCS.base;
const MAIN_AGENT_PROMPT = APP_DOCS.mainAgent;
const MANUAL_DIR_PLACEHOLDER = '{{kit-seat}}';
// 只有 Claude 窗口带 CLAUDE.md：同一句话两种说法写在一处，`{{claude-md?带它时|不带时}}`。
const CLAUDE_MD_CHOICE = /\{\{claude-md\?([^|{}]*)\|([^{}]*)\}\}/g;

// 手册里的路径写成占位符：同一条规矩在 Mac、Windows、打包版上的绝对路径各不相同。
// 统一成 /：Windows 上原生的 \ 贴进 Git Bash 会被当转义吃掉，Node 的文件工具两边都认 /。
function renderManual(contents, { claudeMd }) {
  const root = SEAT_DIR.split(path.sep).join('/');
  // split/join 是照着字面换：replaceAll 的替换串会把路径里的 $& 这类当特殊记号，占位符就换不掉。
  const text = contents.toString('utf8').split(MANUAL_DIR_PLACEHOLDER).join(root)
    .replace(CLAUDE_MD_CHOICE, (_, withClaude, without) => (claudeMd ? withClaude : without));
  return Buffer.from(text);
}

function handoffMode(cfg) {
  if (!isHandoffMode(cfg.compactKind)) {
    throw new Error(`Cannot read the App manual for compactKind "${cfg.compactKind}": must be ${modeDescription}`);
  }
  return cfg.compactKind;
}

function readManual(cfg, generated, claudeMd) {
  const mode = handoffMode(cfg);
  const render = (file) => renderManual(readSource(file, { generated }).contents, { claudeMd });
  const lead = LEAD_BY_MODE[mode].map(render);
  const attached = MANUAL_BY_MODE[mode].map((file) => readSource(file, { generated }));
  return { habits: render(COMMON_HABITS), rendered: render(HARNESS_MANUAL), lead, attached };
}

function generatedPromptPath(cfg) {
  return generatedPath(cfg, '.md');
}

// Pi 把渲染好的常驻手册按追加段交给 pi，所以它也有一份自己的生成文件。
// 放在 manuals/ 子目录里：同一个目录下带后缀的话，id 叫 `studio-manual` 的窗口的提示文件
// 和 id 叫 `studio` 的窗口的手册文件会同名、互相覆写。
function generatedManualPath(cfg) {
  return path.resolve(
    cfg.workDir, '.mousecrew', 'system-prompts', 'manuals', `${encodeURIComponent(cfg.id)}.md`,
  );
}

function generatedPath(cfg, suffix) {
  return path.resolve(
    cfg.workDir, '.mousecrew', 'system-prompts', `${encodeURIComponent(cfg.id)}${suffix}`,
  );
}

function readSource(file, { optional = false, generated } = {}) {
  let link;
  try {
    link = fs.lstatSync(file);
  } catch (error) {
    if (optional && error.code === 'ENOENT') return null;
    throw new Error(`Cannot read system prompt ${file}: ${error.code || error.message}`, { cause: error });
  }
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) throw new Error('must be a file');
    fs.accessSync(file, fs.constants.R_OK);
    const contents = fs.readFileSync(file);
    const real = fs.realpathSync(file);
    const generatedFiles = generated ? [].concat(generated) : [];
    if (generatedFiles.some((one) => path.resolve(file) === one || real === canonicalDirectory(one))) {
      throw new Error('must not be its generated file');
    }
    return { file, contents, real, symlink: link.isSymbolicLink() };
  } catch (error) {
    throw new Error(`Cannot read system prompt ${file}: ${error.code || error.message}`, { cause: error });
  }
}

function workspaceSource(directory, key, generated) {
  const source = readSource(path.resolve(directory, DOC_FILES[key]), { optional: true, generated });
  return source?.contents.length ? source : null;
}

function personaSources(cfg, generated) {
  return ['system', 'user'].map((key) => workspaceSource(cfg.workDir, key, generated)).filter(Boolean);
}

function ownOrApp(key, own, generated) {
  return own && !isAppCopy(key, own.contents) ? own : readSource(APP_DOCS[key], { generated });
}

// 「带上」和 MAIN-AGENT.md 是设置页按工作区存的，窗口另设了 workDir 也要回工作区那份目录读。
function mainAgentWanted(cfg) {
  if (!isMainAgentWorkspace(cfg.workspace)) return false;
  try {
    return mainAgentIncluded(cfg.workspaceDir);
  } catch (error) {
    const file = path.resolve(cfg.workspaceDir, MAIN_AGENT_SWITCH);
    throw new Error(`Cannot read system prompt ${file}: ${error.code || error.message}`, { cause: error });
  }
}

function mainAgentSources(cfg, generated) {
  if (!mainAgentWanted(cfg)) return [];
  return [ownOrApp('mainAgent', workspaceSource(cfg.workspaceDir, 'mainAgent', generated), generated)];
}

function promptDirectory(directory) {
  for (const part of [path.dirname(directory), directory]) {
    try {
      const stat = fs.lstatSync(part);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new Error(`Not a private prompt directory: ${part}`);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      fs.mkdirSync(part, { recursive: true, mode: 0o700 });
    }
  }
  fs.chmodSync(directory, 0o700);
}

function writeGenerated(cfg, sections, generated = generatedPromptPath(cfg)) {
  const directory = path.dirname(generated);
  const contents = Buffer.concat(sections.filter(section => section.length > 0).flatMap(
    (section, index) => index === 0 ? [section] : [Buffer.from('\n\n'), section],
  ));
  const temporary = `${generated}.${crypto.randomUUID()}.tmp`;
  let created = false;
  try {
    promptDirectory(directory);
    const fd = fs.openSync(temporary, 'wx', 0o600);
    created = true;
    try { fs.writeFileSync(fd, contents); } finally { fs.closeSync(fd); }
    fs.renameSync(temporary, generated);
    fs.chmodSync(generated, 0o600);
  } catch (error) {
    throw new Error(`Cannot generate system prompt ${generated}: ${error.code || error.message}`, { cause: error });
  } finally {
    if (created) {
      try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
  return generated;
}

function buildClaudeSystemPrompt(cfg) {
  const generated = generatedPromptPath(cfg);
  const opening = readSource(OPENING_LINE, { generated });
  const persona = personaSources(cfg, generated);
  const base = ownOrApp('base', workspaceSource(cfg.workDir, 'base', generated), generated);
  const mainAgent = mainAgentSources(cfg, generated);
  const manual = readManual(cfg, generated, true);
  const configured = cfg.systemPromptFile
    ? readSource(path.resolve(cfg.workDir, cfg.systemPromptFile), { generated })
    : null;
  const file = writeGenerated(cfg, [
    opening.contents,
    ...persona.map((source) => source.contents),
    ...manual.lead,
    base.contents,
    ...mainAgent.map((source) => source.contents),
    manual.habits,
    manual.rendered,
    ...manual.attached.map((source) => source.contents),
    ...(configured ? [configured.contents] : []),
  ]);
  return {
    file,
    settings: {
      claudeMdExcludes: ancestorMemoryExcludes(cfg),
      pluginConfigs: {
        'cc-plugin-agents-md@builtin': { options: { instructionFiles: 'claude-md-and-agents-md' } },
      },
      // 读说明书和出厂 skill 不弹审批卡；只到这两个文件夹，不放整个 kit/seat。
      permissions: { additionalDirectories: [MANUAL_DIR, SKILLS_DIR] },
    },
  };
}

function buildPiSystemPrompt(cfg) {
  const generated = [generatedPromptPath(cfg), generatedManualPath(cfg)];
  const opening = readSource(OPENING_LINE, { generated });
  const persona = personaSources(cfg, generated);
  const mainAgent = mainAgentSources(cfg, generated);
  const manual = readManual(cfg, generated, false);
  const agents = workspaceSource(cfg.workDir, 'agents', generated);
  const file = writeGenerated(cfg, [
    opening.contents,
    ...persona.map((source) => source.contents),
    ...manual.lead,
    ...mainAgent.map((source) => source.contents),
  ], generated[0]);
  const appendedManual = writeGenerated(cfg, [manual.habits, manual.rendered], generated[1]);
  return {
    file,
    append: [
      appendedManual,
      ...manual.attached.map((source) => source.file),
      ...(agents ? [agents.file] : []),
    ],
  };
}

function buildAcpSystemPrompt(cfg) {
  const opening = readSource(OPENING_LINE);
  const persona = personaSources(cfg);
  const mainAgent = mainAgentSources(cfg);
  const manual = readManual(cfg, undefined, false);
  const agents = workspaceSource(cfg.workDir, 'agents');
  const configured = cfg.systemPromptFile
    ? readSource(path.resolve(cfg.workDir, cfg.systemPromptFile)) : null;
  const text = sources => sources
    .filter(source => source?.contents.length)
    .map(source => source.contents.toString('utf8'));
  return [
    ...text([opening, ...persona]),
    ...manual.lead.map(lead => lead.toString('utf8')),
    ...text(mainAgent),
    manual.habits.toString('utf8'),
    manual.rendered.toString('utf8'),
    ...text([...manual.attached, agents, configured]),
    '长时间或可能长静默的命令用 App 的 background_run；用 background_output 看输出、background_list 查任务、background_input 续输入、background_stop 停任务。任务完成由 App 排队叫醒，读过最终输出就不再叫醒。不要用 shell 的 &，也不要用厂商自带转后台：这些跑法 App 看不见，跑完叫不醒你，窗口闲置时会连它一起停掉。',
    ...(ACP_PROVIDERS[cfg.acp?.provider]?.backgroundAdvice
      ? [ACP_PROVIDERS[cfg.acp.provider].backgroundAdvice] : []),
    ...(ACP_PROVIDERS[cfg.acp?.provider]?.modelsWithoutImages?.includes(cfg.acp?.model)
      ? ['你看不了图片，别去读图片文件。'] : []),
  ].join('\n\n');
}

module.exports = {
  ATTACHED_NOTE,
  BASE_PROMPT,
  COMMON_HABITS,
  EMBEDDED_MANUAL,
  HARNESS_MANUAL,
  LEAD_BY_MODE,
  MAIN_AGENT_PROMPT,
  MANUAL_BY_MODE,
  MANUAL_DIR,
  OPENING_LINE,
  SKILLS_DIR,
  WORK_COMPANION_NOTE,
  generatedManualPath,
  renderManual,
  buildAcpSystemPrompt,
  buildClaudeSystemPrompt,
  buildPiSystemPrompt,
  generatedPromptPath,
};
