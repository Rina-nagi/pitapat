const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const prepareFactorySeats = require('../src/lib/factory-seats');
const { CREW_TOOL_NAMES } = require('../src/lib/McpConfig');
const { LEAD_BY_MODE, MAIN_AGENT_PROMPT } = require('../src/lib/runners/system-prompt');
const { assertOnPosix } = require('./posix-only');
const perms = require('./permission-fixture');

const IDS = ['companion'];
const CONTENT = path.join(__dirname, '..', 'kit', 'seat');
const ROLE_SKILLS = ['architect', 'auditor', 'coder', 'frontend-builder'];
const SKILLS = [
  'mousecrew-compact',
  'mousecrew-auditor',
  'mousecrew-compact-companion',
  'mousecrew-compact-work',
  'mousecrew-coder',
  'mousecrew-memory-entries',
  'mousecrew-new-project',
  'mousecrew-frontend',
  'mousecrew-workflow',
].sort();
const MANUAL = path.join(CONTENT, 'manual');
const WORKFLOW_SKILL = path.join(CONTENT, 'skills', 'mousecrew-workflow', 'SKILL.md');
const SEAT_DIR = CONTENT;
const residentManual = () => fs.readFileSync(path.join(CONTENT, 'harness-manual.md'), 'utf8');
const ATTACHED_SENTENCE = /这七份已经接在后面，不用再读/;
const chapter = name => fs.readFileSync(path.join(MANUAL, name), 'utf8');
const COMPACT_SKILL_FIXTURE = path.join(__dirname, 'fixtures', 'mousecrew-compact.md');
const WORK_SKILL_FIXTURE = path.join(__dirname, 'fixtures', 'mousecrew-compact-work.md');
const COMPANION_SKILL_OPENING = '下一个你（换了新会话，或者压缩完以后）眼前只有这一份，加上最后一小段原话；更早的原话还在磁盘上，要的时候去搜。上一份压缩块此刻还在你眼前，可它不会再交给下一个你：上一份里还活着的东西，这一份不写，就没了。';
const COMPACT_REMINDER = '【App 的提醒，不是她说的话】上下文快满了，照下面这一段写一份压缩块，直接回在这里：不用调工具、不用写文件，回完就结束。\n';
const COMPACT_LOCATION = '这份压缩块的完整版（每件事的详情都在里面）在：{{file}}。上一份在：{{previous}}。压缩之前的完整记录在：{{sessionFile}}。\n';
const WASH_MESSAGE = '【App 的提醒，不是她说的话】要换新会话了。照 {{skill}} 里写的，把这一窗写成一份交接，存到 {{path}}。写完就好，不用再回复别的。要翻以前的交接或压缩块，就单独一行跑「mousecrew-recall <要找的词> .mousecrew/handoff .mousecrew/compact」，前面不接 ls、cd，后面不接 | head、2>&1、|| true。\n';
const RECALL_FALLBACK = [
  '她提起「手上还有」里的哪一件，先照使用手册「记事、查记忆」找回约定；要查这份就用 mousecrew-recall <要找的词> {{full}} 搜。跟她确认还按找回的约定做，再动手。',
  '动手之前、回答之前，只要有一处细节拿不准、有一个数没核过，而弄错了会做错事：必须先去查，查到了再做。查的时候用 mousecrew-recall <要找的词> [<文件>]（不给文件就搜这个工作区说过的话），它只给命中处前后一小段；要多看，照它给的那一句打开。不许把整份读进来。',
  '',
].join('\n');
const MEMORY_MANUAL = [
  '## 记忆：东西记在哪，怎么找',
  '',
  '上下文会被压缩，会换窗。记不住的都在下面这些地方。',
  '',
  '**写**',
  '- 聊出结果、做完一段，当场写到线上（`thread_log`）；一窗之内开始又做完的小事不建线。一件事一条线，名字用她叫它的词。定到哪变了就改「下一步」（`thread_set`）。',
  '- 过了这一窗还没结的事，换窗时 App 会叫你归线。',
  '',
  '**查，按这个顺序，查到就停**',
  '1. 线和单：`thread_show`、`order_show`，不知道名字就 `thread_list`。这是「现在到哪了」。线和单打架信单。',
  '2. 交接和压缩块：`mousecrew-recall <词> .mousecrew/handoff .mousecrew/compact`。这是「那一窗」，最新的排最前，以最新的为准。',
  '3. 说过的话：`mousecrew-recall <词>`。她和你说的原话，没有工具调用。',
  '4. 这一窗的完整记录：`mousecrew-recall --record <词>`。原文用来捞细节或核查，不是第一步。',
  '',
  '**落盘的文件**：都在工作区 `.mousecrew/` 底下，按窗口分：`handoff/<窗口>/` 交接，`compact/<窗口>/` 压缩块，`sessions/<窗口>/` 完整记录。',
  '',
  '记下来的都可能过时。动手前、说状态前，对着现场核。',
].join('\n');

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-desktop-seats-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function seedRecord(root, id) {
  return JSON.parse(fs.readFileSync(path.join(root, id, '.mousecrew', 'factory-seeded.json'), 'utf8'));
}

test('the installed work compaction skill matches the approved text byte for byte', () => {
  assert.equal(
    fs.readFileSync(path.join(CONTENT, 'skills', 'mousecrew-compact-work', 'SKILL.md'), 'utf8'),
    fs.readFileSync(WORK_SKILL_FIXTURE, 'utf8'),
  );
});

test('the companion compaction skill keeps the approved opening paragraph', () => {
  const skill = fs.readFileSync(path.join(CONTENT, 'skills', 'mousecrew-compact-companion', 'SKILL.md'), 'utf8');
  assert.equal(skill.split('\n')[4], COMPANION_SKILL_OPENING);
});

test('wash prompt, recall fallback, and manual match the approved handoff text', () => {
  assert.equal(fs.readFileSync(path.join(CONTENT, 'wash-message.md'), 'utf8'), WASH_MESSAGE);
  assert.equal(fs.readFileSync(path.join(CONTENT, 'recall-fallback.md'), 'utf8'), RECALL_FALLBACK);
  assert.equal(chapter('memory.md').trimEnd(), MEMORY_MANUAL);
  assert.equal(fs.existsSync(path.join(MANUAL, 'handoff.md')), false);
  const habits = fs.readFileSync(path.join(CONTENT, 'common-habits.md'), 'utf8');
  for (const phrase of ['不用自己挑时间或起文件名', '「手上的事·详情」之前的部分', '文件和记录位置']) {
    assert.ok(habits.includes(phrase), phrase);
  }
  assert.equal(chapter('memory.md').includes('- **交接放哪**：'), false);
});

test('the manual tells a mouse to keep working until done, blocked, or waiting on a decision', () => {
  const manual = residentManual();
  const talk = manual.match(/## 说话[\s\S]*?(?=\n## )/)[0];
  const keepGoing = talk.split('\n').find(line => line.startsWith('- **接了活就一直干到头'));
  assert.ok(keepGoing, '「说话」那节没有「接了活就一直干到头」那条');
  for (const phrase of ['这一轮就结束', '交审', '被挡住', '拍板']) assert.match(keepGoing, new RegExp(phrase));
  const background = chapter('background-tasks.md');
  for (const stale of ['把结果告诉人', '要汇报']) assert.equal(background.includes(stale), false, stale);
  assert.match(background, /接着干/);
});

test('the manual teaches workspace-name assignment and the no-main side-window route', () => {
  const section = chapter('windows.md');
  for (const phrase of ['负责人可以写明确窗口 id，也可以写工作区名', '用工作区名且工作区没有主窗时，单必须挂线',
    '明确写副窗 id 时，没挂线仍照旧由那个副窗接',
    '醒着就进、收着就接回', '开不了会在群里报清原因，不会退去别的线']) {
    assert.match(section, new RegExp(phrase));
  }
});

test('the manual tool section names exactly the tools that ship in kit/tools', () => {
  const manual = fs.readFileSync(WORKFLOW_SKILL, 'utf8');
  const sectionMatch = manual.match(/## 干活的工具[\s\S]*?(?=\n## )/);
  assert.ok(sectionMatch, '手册读坏：找不到「干活的工具」那一节（⛔ 当成 0 个工具）');
  const listed = [...sectionMatch[0].matchAll(/^- `([a-z-]+)`：/gm)].map((match) => match[1]).sort();
  assert.notEqual(listed.length, 0, '手册读坏：那一节一个工具行都没读到');
  const shipped = fs.readdirSync(path.join(__dirname, '..', 'kit', 'tools'))
    .filter((name) => name.endsWith('.py')).map((name) => name.slice(0, -3)).sort();
  assert.deepEqual(listed, shipped);
});

// 常驻那份里一条都不许少的横切规矩（拆单书「横切规矩：一条都不许进说明书」）。
const CROSS_CUTTING = [
  '## 你在哪',
  '**你的回复就是你发出去的消息。**',
  '- **接了活就一直干到头再回。**',
  '过程、命令、长输出放进工单或文件',
  '一轮什么也没说，群里会出现「（你）没有回复」',
  '收到的消息说的是它**进队列那一刻**的世界',
  '**私聊**：人发来什么你就收到什么',
  '## 用工具前先问人',
  '等人点的时候你的计时是停的',
  '⛔ 不换一个工具去做同一件事',
  '## ⚠️ 还接不通的（等机制补上，别照着试）',
];

function directoryRows(manual) {
  const match = manual.match(/## 说明书目录\n([\s\S]*?)(?=\n## )/);
  assert.ok(match, '常驻手册读坏：找不到「说明书目录」那一段');
  const rows = match[1].split('\n').filter(line => line.startsWith('- '));
  assert.notEqual(rows.length, 0, '常驻手册读坏：目录里一行都没有');
  return rows;
}

const leadSources = () => [...new Set(Object.values(LEAD_BY_MODE).flat())]
  .map(file => ({ file, text: fs.readFileSync(file, 'utf8') }));

// 某种模式人格后面接的那几份也能指说明书；每个引用都要写成反引号里的 {{kit-seat}}/…，
// 拼错的占位符、同一行里另一个格式坏的引用、指的文件不在，都报是哪一份哪一行。
const LEAD_POINTER = /`\{\{kit-seat\}\}\/([^`]+)`/g;
function leadPointers(leads) {
  const pointed = [];
  for (const { file, text } of leads) {
    text.split('\n').forEach((line, index) => {
      const found = [...line.matchAll(LEAD_POINTER)].map(match => match[1]);
      const rest = line.replace(LEAD_POINTER, '');
      assert.ok(!/\{\{|\}\}|kit-seat/.test(rest),
        `${path.basename(file)} 第 ${index + 1} 行认不出指的是哪个文件：${line}`);
      for (const relative of found) {
        assert.ok(fs.existsSync(path.join(SEAT_DIR, relative)),
          `${path.basename(file)} 第 ${index + 1} 行指的文件不在：${line}`);
        pointed.push(relative);
      }
    });
  }
  return pointed;
}

// 目录里每一行都得指到一份真说明书；认不出指向哪一行、指的文件不在，当场报是哪一行。
// 每份说明书要么常驻目录里有一行，要么被某种模式人格后面接的那份指到；主 agent 那份直接拼进提示，不用指。
function assertDirectory(manual, leads = leadSources()) {
  const rows = directoryRows(manual);
  const pointed = new Set();
  for (const row of rows) {
    const [, relative] = row.match(/`\{\{kit-seat\}\}\/([^`]+)`/) || [];
    assert.ok(relative, `目录里这一行认不出指的是哪个文件：${row}`);
    const file = path.join(SEAT_DIR, relative);
    assert.ok(fs.existsSync(file), `目录里的这一行指的文件不在：${row}`);
    pointed.add(path.relative(MANUAL, file));
  }
  for (const relative of leadPointers(leads)) pointed.add(path.relative(MANUAL, path.join(SEAT_DIR, relative)));
  pointed.add(path.relative(MANUAL, MAIN_AGENT_PROMPT));
  for (const name of fs.readdirSync(MANUAL).filter(file => file.endsWith('.md'))) {
    assert.ok(pointed.has(name), `说明书 ${name} 在目录里没有一行，也没有哪种模式的引路指到它`);
  }
  return rows;
}

function assertCrossCutting(manual, rules) {
  assert.notEqual(rules.length, 0, '横切那张单子空了');
  for (const rule of rules) assert.ok(manual.includes(rule), `常驻那份里少了这条横切规矩：${rule}`);
}

test('the resident manual fits the byte budget, keeps every cross-cutting rule, and points at every chapter', () => {
  const manual = residentManual();
  const measured = Buffer.byteLength(manual, 'utf8');
  assert.ok(measured <= 4_900, `常驻那份源文件 ${measured} 字节，超过 4,900`);
  assertCrossCutting(manual, CROSS_CUTTING);
  const rows = assertDirectory(manual);
  for (const name of ['order_show', 'order_list', 'thread_show', 'thread_log', 'roster_list', 'status']) {
    assert.equal(CREW_TOOL_NAMES.includes(name), true);
    assert.ok(rows.some(row => row.includes(`\`${name}\``)), `目录没点名 ${name}`);
  }
  assert.ok(rows.some(row => row.includes('skills/mousecrew-workflow/SKILL.md')),
    '目录里没有一行指到 mousecrew-workflow 那份 skill');
  assert.doesNotMatch(manual, ATTACHED_SENTENCE);
  assert.match(fs.readFileSync(path.join(CONTENT, 'attached-note.md'), 'utf8'), ATTACHED_SENTENCE);
});

test('the attached-chapters sentence lives in exactly one kit file', () => {
  const hits = [];
  const walk = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.name.endsWith('.md') && ATTACHED_SENTENCE.test(fs.readFileSync(file, 'utf8'))) {
        hits.push(path.relative(CONTENT, file));
      }
    }
  };
  walk(CONTENT);
  assert.deepEqual(hits, ['attached-note.md'], `这句只该在 attached-note.md 里：${hits.join(', ')}`);
});

test('the resident-manual gates report the line or rule they could not read', () => {
  const manual = residentManual();
  assert.throws(() => directoryRows(manual.replace(/## 说明书目录[\s\S]*?(?=\n## )/, '## 别的\n')),
    /找不到「说明书目录」那一段/);
  assert.throws(() => assertDirectory(manual.replace(/## 说明书目录\n([\s\S]*?)(?=\n## )/, '## 说明书目录\n\n')),
    /目录里一行都没有/);
  assert.throws(() => assertDirectory(manual.replace('`{{kit-seat}}/manual/threads.md`', 'threads.md')),
    /认不出指的是哪个文件/);
  assert.throws(() => assertDirectory(manual.replace('`{{kit-seat}}/manual/threads.md`', '`{{kit-seat}}/manual/gone.md`')),
    /指的文件不在/);
  const leads = leadSources();
  const withLeadLine = line => leads.map(lead => ({ ...lead, text: `${lead.text}${line}\n` }));
  assert.throws(() => assertDirectory(manual, withLeadLine('`{{kit-seat}}/manual/gone.md`')),
    /work-companion-note\.md 第 \d+ 行指的文件不在/);
  for (const line of ['{{kit-seat}}/manual/threads.md', '`{{kit-set}}/manual/threads.md`',
    '`{{kit-seat}}/manual/threads.md`、{{kit-seat}}/manual/meeting.md']) {
    assert.throws(() => assertDirectory(manual, withLeadLine(line)), /work-companion-note\.md 第 \d+ 行认不出指的是哪个文件/);
  }
  const threadsRow = manual.split('\n').find(line => line.includes('`{{kit-seat}}/manual/threads.md`'));
  assert.throws(() => assertDirectory(manual.replace(`${threadsRow}\n`, '')),
    /说明书 threads\.md 在目录里没有一行，也没有哪种模式的引路指到它/);
  assert.throws(() => assertCrossCutting(manual, []), /横切那张单子空了/);
  assert.throws(() => assertCrossCutting(manual, ['常驻那张单子上没写过的一句话']), /少了这条横切规矩/);
});

test('the roster and calling rules live in the group-calls chapter', () => {
  const calls = chapter('group-calls.md');
  const groupRule = calls.split('\n').find(line => line.startsWith('- 想叫谁：'));
  assert.ok(groupRule, '说明书里没有「想叫谁」那条');
  for (const name of ['roster_list', 'group_reply_to']) {
    assert.equal(CREW_TOOL_NAMES.includes(name), true);
    assert.equal(groupRule.includes(`\`${name}\``), true);
  }
  const noticeRow = chapter('crew-board.md').split('\n').find(line => line.startsWith('- 派单、待审'));
  assert.match(noticeRow, /退回、合了/);
  assert.match(chapter('crew-board.md'), /方向、花钱或不可逆决定/);
  assert.match(chapter('crew-board.md'), /order_comment/);
});

test('the installed in-session compaction skill matches the approved text byte for byte', () => {
  assert.equal(
    fs.readFileSync(path.join(CONTENT, 'skills', 'mousecrew-compact', 'SKILL.md'), 'utf8'),
    fs.readFileSync(COMPACT_SKILL_FIXTURE, 'utf8'),
  );
  assert.equal(fs.readFileSync(path.join(CONTENT, 'compact-reminder.md'), 'utf8'), COMPACT_REMINDER);
  assert.equal(fs.readFileSync(path.join(CONTENT, 'compact-location.md'), 'utf8'), COMPACT_LOCATION);
});

test('a fresh installation creates only companion with its personality and App skills', (t) => {
  const root = workspace(t);
  const workspaces = path.join(root, 'workspaces');
  const agentsFile = path.join(root, 'agents.json');
  const roster = prepareFactorySeats(workspaces, agentsFile);

  assert.deepEqual(JSON.parse(fs.readFileSync(agentsFile, 'utf8')), roster);
  assert.deepEqual(roster.workspaces.map((seat) => seat.id), IDS);
  assert.deepEqual(roster.agents, []);
  assert.deepEqual(fs.readdirSync(workspaces), IDS);
  for (const id of IDS) {
    const workDir = path.join(workspaces, id);
    assert.equal(
      fs.readFileSync(path.join(workDir, 'SYSTEM.md'), 'utf8'),
      fs.readFileSync(path.join(CONTENT, 'companion-SYSTEM.md'), 'utf8'),
    );
    assert.equal(fs.existsSync(path.join(workDir, 'AGENTS.md')), false);
    assert.equal(fs.existsSync(path.join(workDir, 'CLAUDE.md')), false);
    assert.deepEqual(fs.readdirSync(path.join(workDir, '.agents', 'skills')).sort(), SKILLS);
    const link = path.join(workDir, '.claude', 'skills');
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    // Windows 的 junction 读回绝对路径，POSIX 的符号链接保留相对路径。
    assert.equal(fs.readlinkSync(link),
      process.platform === 'win32' ? path.join(workDir, '.agents', 'skills') : '../.agents/skills');
    for (const skill of SKILLS) {
      const factory = fs.readFileSync(path.join(CONTENT, 'skills', skill, 'SKILL.md'), 'utf8');
      assert.equal(fs.readFileSync(path.join(workDir, '.agents', 'skills', skill, 'SKILL.md'), 'utf8'), factory);
      assert.equal(fs.readFileSync(path.join(link, skill, 'SKILL.md'), 'utf8'), factory);
    }
  }
});

test('legacy desktop rosters are backed up and migrated once without changing window ids', (t) => {
  const root = workspace(t);
  const agentsFile = path.join(root, 'agents.json');
  const original = JSON.stringify({ agents: [
    {
      id: 'companion', displayName: 'Companion', transport: 'local',
      runner: ['va', 'cant'].join(''), workDir: path.join(root, 'companion'),
    },
    {
      id: 'backend', displayName: 'Worker', transport: 'local', runner: 'claude',
      workDir: path.join(root, 'backend'), model: 'model-a',
    },
    { id: 'remote-worker', displayName: 'Remote', transport: 'remote' },
    {
      id: 'terminal-worker', displayName: 'Terminal', transport: 'terminal',
      terminal: { adapter: 'tmux', target: 'worker' },
    },
  ] }, null, 2) + '\n';
  fs.writeFileSync(agentsFile, original);

  prepareFactorySeats(root, agentsFile);
  const migratedText = fs.readFileSync(agentsFile, 'utf8');
  const migrated = JSON.parse(migratedText);
  assert.equal(fs.readFileSync(`${agentsFile}.pre-workspaces.bak`, 'utf8'), original);
  assert.deepEqual(migrated.workspaces.map(({ id }) => id), ['companion', 'backend']);
  assert.deepEqual(migrated.agents.map(({ id, workspace }) => ({ id, workspace })), [
    { id: 'backend', workspace: 'backend' },
    { id: 'remote-worker', workspace: undefined },
    { id: 'terminal-worker', workspace: undefined },
  ]);
  assert.equal(Object.hasOwn(migrated.agents[0], 'workDir'), false);
  assert.deepEqual(migrated.agents.slice(1), JSON.parse(original).agents.slice(2));

  prepareFactorySeats(root, agentsFile);
  assert.equal(fs.readFileSync(agentsFile, 'utf8'), migratedText);
  assert.equal(fs.readFileSync(`${agentsFile}.pre-workspaces.bak`, 'utf8'), original);
});

for (const agent of [
  { id: 'remote-worker', transport: 'remote' },
  {
    id: 'terminal-worker', transport: 'terminal',
    terminal: { adapter: 'tmux', target: 'worker' },
  },
]) {
  test(`${agent.transport} server rosters without local workspaces are not migrated`, (t) => {
    const root = workspace(t);
    const agentsFile = path.join(root, 'agents.json');
    const original = JSON.stringify({ agents: [agent] }, null, 4) + '\n';
    fs.writeFileSync(agentsFile, original);

    prepareFactorySeats(path.join(root, 'factory-seats'), agentsFile);

    assert.equal(fs.readFileSync(agentsFile, 'utf8'), original);
    assert.equal(fs.existsSync(`${agentsFile}.pre-workspaces.bak`), false);
  });
}

test('a pre-487 companion without SYSTEM.md is seeded once and left alone afterwards', (t) => {
  const root = workspace(t);
  const companion = path.join(root, 'companion');
  fs.mkdirSync(companion);
  fs.writeFileSync(path.join(companion, 'AGENTS.md'), 'user instructions\n');
  fs.writeFileSync(path.join(companion, 'CLAUDE.md'), '@AGENTS.md\n');
  for (const name of ['AGENTS.md', 'CLAUDE.md']) {
    fs.utimesSync(path.join(companion, name), new Date(1_000_000), new Date(1_000_000));
  }
  const before = new Map(['AGENTS.md', 'CLAUDE.md'].map(name => [name, {
    bytes: fs.readFileSync(path.join(companion, name)),
    mtimeMs: fs.statSync(path.join(companion, name)).mtimeMs,
  }]));
  prepareFactorySeats(root);

  for (const [name, original] of before) {
    assert.deepEqual(fs.readFileSync(path.join(companion, name)), original.bytes);
    assert.equal(fs.statSync(path.join(companion, name)).mtimeMs, original.mtimeMs);
  }
  assert.equal(
    fs.readFileSync(path.join(companion, 'SYSTEM.md'), 'utf8'),
    fs.readFileSync(path.join(CONTENT, 'companion-SYSTEM.md'), 'utf8'),
  );
  assert.deepEqual(Object.keys(seedRecord(root, 'companion').seeded), ['SYSTEM.md']);

  fs.writeFileSync(path.join(companion, '.agents', 'skills', 'user-skill.md'), 'user skill\n');
  const claudeSkills = path.join(companion, '.claude', 'skills');
  fs.unlinkSync(claudeSkills);
  fs.mkdirSync(claudeSkills);
  fs.writeFileSync(path.join(claudeSkills, 'existing.md'), 'keep me\n');
  fs.rmSync(path.join(companion, 'SYSTEM.md'));

  prepareFactorySeats(root);

  assert.equal(fs.existsSync(path.join(companion, 'SYSTEM.md')), false, 'a seeded SYSTEM.md is not added back');
  for (const [name, original] of before) {
    assert.deepEqual(fs.readFileSync(path.join(companion, name)), original.bytes);
    assert.equal(fs.statSync(path.join(companion, name)).mtimeMs, original.mtimeMs);
  }
  assert.equal(fs.readFileSync(path.join(companion, '.agents', 'skills', 'user-skill.md'), 'utf8'), 'user skill\n');
  assert.equal(fs.lstatSync(claudeSkills).isDirectory(), true);
  assert.equal(fs.readFileSync(path.join(claudeSkills, 'existing.md'), 'utf8'), 'keep me\n');
});

test('every factory seat records the instruction file it seeded, once', (t) => {
  const root = workspace(t);
  prepareFactorySeats(root);
  for (const id of IDS) {
    const name = id === 'companion' ? 'SYSTEM.md' : 'AGENTS.md';
    const record = seedRecord(root, id);
    assert.deepEqual(Object.keys(record.seeded), [name]);
    assert.match(record.seeded[name], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  }
  assert.deepEqual(
    fs.readdirSync(path.join(root, 'companion', '.mousecrew')).filter((name) => name.endsWith('.tmp')),
    [],
    'the record is written through a temp file that is gone afterwards',
  );
});

test('a seeded companion personality stays deleted or empty after later preparation', (t) => {
  const root = workspace(t);
  prepareFactorySeats(root);
  const personality = path.join(root, 'companion', 'SYSTEM.md');
  fs.rmSync(personality);
  prepareFactorySeats(root);
  assert.equal(fs.existsSync(personality), false);
  fs.writeFileSync(personality, '');
  prepareFactorySeats(root);
  assert.equal(fs.readFileSync(personality, 'utf8'), '');
  assert.deepEqual(Object.keys(seedRecord(root, 'companion').seeded), ['SYSTEM.md']);
});

test('files the person already owns are left alone and count as seeded', (t) => {
  const root = workspace(t);
  fs.mkdirSync(path.join(root, 'companion'));
  fs.writeFileSync(path.join(root, 'companion', 'SYSTEM.md'), 'my own personality\n');
  fs.mkdirSync(path.join(root, 'backend'));
  fs.writeFileSync(path.join(root, 'backend', 'AGENTS.md'), 'my own manual\n');
  const external = path.join(root, 'person-owned.md');
  fs.writeFileSync(external, 'person-owned\n');
  fs.mkdirSync(path.join(root, 'auditor'));
  fs.symlinkSync(external, path.join(root, 'auditor', 'AGENTS.md'));

  prepareFactorySeats(root, null, { warn: () => {} });

  assert.equal(fs.readFileSync(path.join(root, 'companion', 'SYSTEM.md'), 'utf8'), 'my own personality\n');
  assert.equal(fs.readFileSync(path.join(root, 'backend', 'AGENTS.md'), 'utf8'), 'my own manual\n');
  assert.equal(fs.lstatSync(path.join(root, 'auditor', 'AGENTS.md')).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(external, 'utf8'), 'person-owned\n');
  assert.deepEqual(Object.keys(seedRecord(root, 'companion').seeded), ['SYSTEM.md']);
  assert.equal(fs.existsSync(path.join(root, 'backend', '.mousecrew')), false);
  assert.equal(fs.existsSync(path.join(root, 'auditor', '.mousecrew')), false);

  fs.writeFileSync(path.join(root, 'companion', 'SYSTEM.md'), '');
  fs.rmSync(path.join(root, 'backend', 'AGENTS.md'));
  prepareFactorySeats(root, null, { warn: () => {} });
  assert.equal(fs.readFileSync(path.join(root, 'companion', 'SYSTEM.md'), 'utf8'), '');
  assert.equal(fs.existsSync(path.join(root, 'backend', 'AGENTS.md')), false);
});

test('an unusable seed record falls back to the old rules and never writes outside the seat', (t) => {
  const root = workspace(t);
  const external = path.join(root, 'external-mousecrew');
  fs.mkdirSync(external);
  const companion = path.join(root, 'companion');
  fs.mkdirSync(companion);
  fs.symlinkSync(external, path.join(companion, '.mousecrew'), 'dir');
  const warnings = [];

  prepareFactorySeats(root, null, { warn: (message) => warnings.push(message) });

  assert.deepEqual(fs.readdirSync(external), [], 'nothing lands in the link target');
  assert.equal(
    fs.readFileSync(path.join(companion, 'SYSTEM.md'), 'utf8'),
    fs.readFileSync(path.join(CONTENT, 'companion-SYSTEM.md'), 'utf8'),
    'without a usable record the old rule still seeds',
  );
  assert.ok(warnings.some((message) => message.includes('.mousecrew')), warnings.join('\n'));

  fs.rmSync(path.join(companion, 'SYSTEM.md'));
  prepareFactorySeats(root, null, { warn: () => {} });
  assert.equal(fs.existsSync(path.join(companion, 'SYSTEM.md')), true, 'nothing was recorded, so the old rule applies again');

  const broken = path.join(root, 'broken');
  fs.mkdirSync(path.join(broken, 'companion', '.mousecrew'), { recursive: true });
  fs.writeFileSync(path.join(broken, 'companion', '.mousecrew', 'factory-seeded.json'), '{"seeded":');
  const brokenWarnings = [];
  prepareFactorySeats(broken, null, { warn: (message) => brokenWarnings.push(message) });
  assert.ok(brokenWarnings.some((message) => message.includes('factory-seeded.json')), brokenWarnings.join('\n'));
  assert.equal(
    fs.readFileSync(path.join(broken, 'companion', 'SYSTEM.md'), 'utf8'),
    fs.readFileSync(path.join(CONTENT, 'companion-SYSTEM.md'), 'utf8'),
    'a malformed record counts as unrecorded',
  );
  assert.deepEqual(Object.keys(seedRecord(broken, 'companion').seeded), ['SYSTEM.md'], 'the malformed record is replaced by a valid one');
  assert.deepEqual(
    fs.readdirSync(path.join(broken, 'companion', '.mousecrew')).filter((name) => name.endsWith('.tmp')),
    [],
  );
});

test('a record that cannot even be probed is treated as unrecorded instead of blocking startup', {
  skip: process.getuid?.() === 0
    || (process.platform === 'win32' && 'Windows 有绕过遍历检查，拒了目录的穿过权也挡不住按路径探里面的东西，造不出这一格'),
}, (t) => {
  const root = workspace(t);
  const companion = path.join(root, 'companion');
  const mousecrew = path.join(companion, '.mousecrew');
  fs.mkdirSync(mousecrew, { recursive: true });
  const record = path.join(mousecrew, 'factory-seeded.json');
  const template = fs.readFileSync(path.join(CONTENT, 'companion-SYSTEM.md'), 'utf8');
  const warnings = [];

  // The directory itself can be inspected and is a plain directory, but its
  // children cannot: probing the record fails with EACCES, not with a bad JSON.
  perms.restricting(mousecrew, 0o600, 0o700, () => {
    assert.doesNotThrow(() => prepareFactorySeats(root, null, { warn: (message) => warnings.push(message) }));
    assert.ok(warnings.some((message) => message.includes(record) && /EACCES|EPERM/.test(message)), warnings.join('\n'));
    assert.equal(fs.readFileSync(path.join(companion, 'SYSTEM.md'), 'utf8'), template, 'without a readable record the old rule seeds');
    assert.equal(fs.existsSync(record), false, 'the unreadable record is not replaced');
    assert.ok(
      fs.existsSync(path.join(companion, '.agents', 'skills', SKILLS[0], 'SKILL.md')),
      'a failed seed record does not stop skill installation',
    );
  });

  prepareFactorySeats(root, null, { warn: () => {} });
  assert.deepEqual(Object.keys(seedRecord(root, 'companion').seeded), ['SYSTEM.md'], 'readable again, the seeding is recorded');
  fs.rmSync(path.join(companion, 'SYSTEM.md'));
  prepareFactorySeats(root, null, { warn: () => {} });
  assert.equal(fs.existsSync(path.join(companion, 'SYSTEM.md')), false, 'and a seeded file stays deleted');
});

test('every startup refreshes shipped App skills from disk without changing user skills or instructions', (t) => {
  const root = workspace(t);
  const contentRoot = path.join(root, 'factory');
  fs.cpSync(CONTENT, contentRoot, { recursive: true });
  const workspaces = path.join(root, 'workspaces');
  prepareFactorySeats(workspaces, null, { contentRoot });
  for (const id of IDS) {
    const personal = path.join(workspaces, id, '.agents', 'skills', 'my-own');
    fs.mkdirSync(personal);
    fs.writeFileSync(path.join(personal, 'SKILL.md'), 'user skill\n');
  }
  const personality = path.join(workspaces, 'companion', 'SYSTEM.md');
  fs.writeFileSync(personality, 'user personality\n');
  fs.writeFileSync(path.join(contentRoot, 'companion-SYSTEM.md'), 'new factory personality\n');
  for (const skill of SKILLS) {
    fs.writeFileSync(path.join(contentRoot, 'skills', skill, 'SKILL.md'), `updated ${skill}\n`);
  }

  prepareFactorySeats(workspaces, null, { contentRoot });

  assert.equal(fs.readFileSync(personality, 'utf8'), 'user personality\n');
  for (const id of IDS) {
    for (const skill of SKILLS) {
      assert.equal(fs.readFileSync(path.join(workspaces, id, '.agents', 'skills', skill, 'SKILL.md'), 'utf8'), `updated ${skill}\n`);
    }
    assert.equal(fs.readFileSync(path.join(workspaces, id, '.agents', 'skills', 'my-own', 'SKILL.md'), 'utf8'), 'user skill\n');
  }
});

test('App skill refresh copies the whole shipped tree, preserves modes and extras, and refuses every unsafe target shape', { skip: process.getuid?.() === 0 }, (t) => {
  const root = workspace(t);
  const contentRoot = path.join(root, 'factory');
  fs.cpSync(CONTENT, contentRoot, { recursive: true });
  const sourceSkill = path.join(contentRoot, 'skills', SKILLS[0]);
  const sourceEntry = path.join(sourceSkill, 'SKILL.md');
  const sourceReference = path.join(sourceSkill, 'references', 'x.md');
  const sourceScript = path.join(sourceSkill, 'scripts', 'run.sh');
  fs.mkdirSync(path.dirname(sourceReference), { recursive: true });
  fs.mkdirSync(path.dirname(sourceScript), { recursive: true });
  fs.writeFileSync(sourceReference, 'reference-v1-only-here\n');
  fs.writeFileSync(sourceScript, 'script-v1-only-here\n');
  fs.chmodSync(sourceScript, 0o755);
  const defaults = path.join(root, 'defaults');

  prepareFactorySeats(defaults, null, { contentRoot, warn: () => {} });
  for (const id of IDS) {
    const installed = path.join(defaults, id, '.agents', 'skills', SKILLS[0]);
    assert.equal(fs.readFileSync(path.join(installed, 'references', 'x.md'), 'utf8'), 'reference-v1-only-here\n');
    assert.equal(fs.readFileSync(path.join(installed, 'scripts', 'run.sh'), 'utf8'), 'script-v1-only-here\n');
    assertOnPosix(() => assert.equal(fs.statSync(path.join(installed, 'scripts', 'run.sh')).mode & 0o777, 0o755));
  }

  const installed = path.join(defaults, 'companion', '.agents', 'skills', SKILLS[0]);
  fs.writeFileSync(path.join(installed, 'person-note.md'), 'keep me\n');
  fs.writeFileSync(sourceReference, 'reference-v2-only-here\n');
  fs.writeFileSync(sourceScript, 'script-v2-only-here\n');
  fs.chmodSync(sourceScript, 0o700);
  prepareFactorySeats(defaults, null, { contentRoot, warn: () => {} });
  assert.equal(fs.readFileSync(path.join(installed, 'references', 'x.md'), 'utf8'), 'reference-v2-only-here\n');
  assertOnPosix(() => assert.equal(fs.statSync(path.join(installed, 'scripts', 'run.sh')).mode & 0o777, 0o700));
  assert.equal(fs.readFileSync(path.join(installed, 'person-note.md'), 'utf8'), 'keep me\n', 'files absent from this factory version stay');

  const externalEntry = path.join(root, 'external-entry.md');
  fs.writeFileSync(externalEntry, 'person-owned entry\n');
  fs.rmSync(path.join(installed, 'SKILL.md'));
  fs.symlinkSync(externalEntry, path.join(installed, 'SKILL.md'));
  fs.writeFileSync(sourceEntry, 'skill-v3-only-here\n');
  let warnings = [];
  prepareFactorySeats(defaults, null, { contentRoot, warn: message => warnings.push(message) });
  assert.equal(fs.readFileSync(externalEntry, 'utf8'), 'person-owned entry\n');
  assert.ok(warnings.some(message => message.includes(path.join(installed, 'SKILL.md')) && message.includes('symlink')), warnings.join('\n'));
  fs.rmSync(path.join(installed, 'SKILL.md'));
  prepareFactorySeats(defaults, null, { contentRoot, warn: () => {} });
  assert.equal(fs.readFileSync(path.join(installed, 'SKILL.md'), 'utf8'), 'skill-v3-only-here\n');

  const externalFile = path.join(root, 'external-file.md');
  fs.writeFileSync(externalFile, 'person-owned\n');
  const linkedFile = path.join(installed, 'references', 'x.md');
  fs.rmSync(linkedFile);
  fs.symlinkSync(externalFile, linkedFile);
  fs.writeFileSync(sourceReference, 'reference-v3-only-here\n');
  fs.writeFileSync(sourceScript, 'script-v3-only-here\n');
  warnings = [];
  prepareFactorySeats(defaults, null, { contentRoot, warn: message => warnings.push(message) });
  assert.equal(fs.readFileSync(externalFile, 'utf8'), 'person-owned\n');
  assert.ok(warnings.some(message => message.includes(linkedFile) && message.includes('symlink')), warnings.join('\n'));
  assert.equal(fs.readFileSync(path.join(installed, 'scripts', 'run.sh'), 'utf8'), 'script-v3-only-here\n', 'one failed file does not stop siblings');

  fs.rmSync(path.join(installed, 'references'), { recursive: true, force: true });
  const externalDirectory = path.join(root, 'external-directory');
  fs.mkdirSync(externalDirectory);
  fs.symlinkSync(externalDirectory, path.join(installed, 'references'), 'dir');
  fs.writeFileSync(sourceReference, 'reference-v4-only-here\n');
  warnings = [];
  prepareFactorySeats(defaults, null, { contentRoot, warn: message => warnings.push(message) });
  assert.deepEqual(fs.readdirSync(externalDirectory), [], 'refresh never writes through an ancestor link');
  assert.ok(warnings.some(message => message.includes(path.join(installed, 'references')) && message.includes('symlink')), warnings.join('\n'));

  fs.rmSync(path.join(installed, 'references'));
  fs.writeFileSync(path.join(installed, 'references'), 'not a directory\n');
  fs.writeFileSync(sourceReference, 'reference-v5-only-here\n');
  warnings = [];
  prepareFactorySeats(defaults, null, { contentRoot, warn: message => warnings.push(message) });
  assert.equal(fs.readFileSync(path.join(installed, 'references'), 'utf8'), 'not a directory\n');
  assert.ok(warnings.some(message => message.includes(path.join(installed, 'references')) && message.includes('not a directory')), warnings.join('\n'));

  fs.rmSync(path.join(installed, 'references'));
  fs.mkdirSync(path.join(installed, 'references'));
  fs.mkdirSync(path.join(installed, 'references', 'x.md'));
  fs.writeFileSync(path.join(installed, 'references', 'x.md', 'person-file.md'), 'keep me\n');
  fs.writeFileSync(sourceReference, 'reference-v6-only-here\n');
  warnings = [];
  prepareFactorySeats(defaults, null, { contentRoot, warn: message => warnings.push(message) });
  assert.equal(fs.readFileSync(path.join(installed, 'references', 'x.md', 'person-file.md'), 'utf8'), 'keep me\n');
  assert.ok(warnings.some(message => message.includes(path.join(installed, 'references', 'x.md')) && /EISDIR|is a directory/.test(message)), warnings.join('\n'));
  fs.rmSync(path.join(installed, 'references', 'x.md'), { recursive: true });
  prepareFactorySeats(defaults, null, { contentRoot, warn: () => {} });

  const otherSourceProof = path.join(contentRoot, 'skills', SKILLS[1], 'references', 'refresh-proof.md');
  fs.mkdirSync(path.dirname(otherSourceProof), { recursive: true });
  fs.writeFileSync(otherSourceProof, 'other-skill-refreshed-this-run\n');
  const scriptTarget = path.join(installed, 'scripts', 'run.sh');
  fs.writeFileSync(sourceScript, 'script-v6-only-here\n');
  perms.restrict(scriptTarget, 0o444);
  warnings = [];
  try {
    prepareFactorySeats(defaults, null, { contentRoot, warn: message => warnings.push(message) });
  } finally {
    perms.allow(scriptTarget, 0o700);
  }
  assert.equal(fs.readFileSync(scriptTarget, 'utf8'), 'script-v3-only-here\n');
  assert.ok(warnings.some(message => message.includes(scriptTarget) && /EACCES|EPERM/.test(message)), warnings.join('\n'));
  assert.equal(
    fs.readFileSync(path.join(defaults, 'companion', '.agents', 'skills', SKILLS[1], 'references', 'refresh-proof.md'), 'utf8'),
    'other-skill-refreshed-this-run\n',
    'a failure still allows another skill to receive content introduced in this run',
  );

  fs.rmSync(installed, { recursive: true });
  fs.writeFileSync(installed, 'not a skill directory\n');
  warnings = [];
  prepareFactorySeats(defaults, null, { contentRoot, warn: message => warnings.push(message) });
  assert.equal(fs.readFileSync(installed, 'utf8'), 'not a skill directory\n');
  assert.ok(warnings.some(message => message.includes(installed) && message.includes('not a directory')), warnings.join('\n'));
  fs.rmSync(installed);

  const externalSkill = path.join(root, 'external-skill');
  fs.mkdirSync(externalSkill);
  fs.writeFileSync(path.join(externalSkill, 'SKILL.md'), 'user-owned skill\n');
  fs.symlinkSync(externalSkill, installed, 'dir');
  warnings = [];
  prepareFactorySeats(defaults, null, { contentRoot, warn: message => warnings.push(message) });
  assert.deepEqual(fs.readdirSync(externalSkill), ['SKILL.md']);
  assert.equal(fs.readFileSync(path.join(externalSkill, 'SKILL.md'), 'utf8'), 'user-owned skill\n');
  assert.ok(warnings.some(message => message.includes(installed) && message.includes('symlink')), warnings.join('\n'));

  const missing = path.join(contentRoot, 'skills', 'mousecrew-missing-entry');
  fs.mkdirSync(path.join(missing, 'references'), { recursive: true });
  fs.writeFileSync(path.join(missing, 'references', 'only.md'), 'not a skill\n');
  warnings = [];
  prepareFactorySeats(defaults, null, { contentRoot, warn: message => warnings.push(message) });
  assert.ok(warnings.some(message => message.includes(path.join(missing, 'SKILL.md')) && message.includes('missing')), warnings.join('\n'));
  assert.equal(fs.existsSync(path.join(defaults, 'companion', '.agents', 'skills', 'mousecrew-missing-entry')), false);
});

test('companion SYSTEM.md fills absent and zero-byte files but preserves content and links', (t) => {
  const root = workspace(t);
  const companion = path.join(root, 'companion');
  fs.mkdirSync(companion);
  const personality = path.join(companion, 'SYSTEM.md');
  fs.writeFileSync(personality, '');
  prepareFactorySeats(root);
  assert.equal(fs.readFileSync(personality, 'utf8'), fs.readFileSync(path.join(CONTENT, 'companion-SYSTEM.md'), 'utf8'));
  fs.writeFileSync(personality, ' \n');
  prepareFactorySeats(root);
  assert.equal(fs.readFileSync(personality, 'utf8'), ' \n');
  fs.rmSync(personality);
  const external = path.join(root, 'personality.md');
  fs.writeFileSync(external, 'person-owned\n');
  fs.symlinkSync(external, personality);
  prepareFactorySeats(root);
  assert.equal(fs.lstatSync(personality).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(external, 'utf8'), 'person-owned\n');
});

test('read-only skill directory logs the failing file and reason, while other skills still install', (t) => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return t.skip('requires POSIX user permissions');
  const root = workspace(t);
  const locked = path.join(root, 'companion', '.agents', 'skills', SKILLS[0]);
  const target = path.join(locked, 'SKILL.md');
  fs.mkdirSync(locked, { recursive: true });
  perms.restrict(locked, 0o555);
  const warnings = [];
  const warn = t.mock.method(console, 'warn', (message) => warnings.push(message));
  try {
    assert.doesNotThrow(() => prepareFactorySeats(root));
    assert.ok(warnings.some((message) => message.includes(target) && /EACCES|EPERM/.test(message)), warnings.join('\n'));
    assert.ok(fs.existsSync(path.join(root, 'companion', '.agents', 'skills', SKILLS[1], 'SKILL.md')));
  } finally {
    perms.allow(locked, 0o755);
    warn.mock.restore();
  }
});

test('an App skill alias must not overwrite the user skill it points to', (t) => {
  const root = workspace(t);
  const skills = path.join(root, 'companion', '.agents', 'skills');
  const own = path.join(skills, 'my-own');
  fs.mkdirSync(own, { recursive: true });
  fs.writeFileSync(path.join(own, 'SKILL.md'), 'user-owned\n');
  fs.symlinkSync('my-own', path.join(skills, SKILLS[0]), 'dir');
  const warnings = [];
  prepareFactorySeats(root, null, { warn: (message) => warnings.push(message) });
  assert.equal(fs.readFileSync(path.join(own, 'SKILL.md'), 'utf8'), 'user-owned\n');
  assert.ok(warnings.some((message) => message.includes(SKILLS[0]) && message.includes('symlink')));
  assert.ok(fs.existsSync(path.join(skills, SKILLS[1], 'SKILL.md')));
});

test('Windows factory seats request directory junctions', (t) => {
  const root = workspace(t);
  const links = [];
  prepareFactorySeats(root, null, {
    platform: 'win32',
    link(target, linkPath, type) {
      links.push({ target, linkPath, type });
      fs.mkdirSync(linkPath);
    },
  });

  assert.equal(links.length, IDS.length);
  assert.deepEqual(links.map(({ type }) => type), IDS.map(() => 'junction'));
  for (const [index, entry] of links.entries()) {
    assert.equal(entry.target, path.join(root, IDS[index], '.agents', 'skills'));
    assert.equal(entry.linkPath, path.join(root, IDS[index], '.claude', 'skills'));
  }
});

test('factory installation never writes into user-created or external roster workspaces', (t) => {
  const root = workspace(t);
  const external = path.join(root, 'user-project');
  fs.mkdirSync(external);
  fs.writeFileSync(path.join(external, 'AGENTS.md'), 'project instructions\n');
  const agentsFile = path.join(root, 'agents.json');
  const original = JSON.stringify({
    workspaces: [{ id: 'custom', displayName: 'Custom', workDir: external }], agents: [],
  });
  fs.writeFileSync(agentsFile, original);
  prepareFactorySeats(path.join(root, 'factory-seats'), agentsFile);
  assert.deepEqual(fs.readdirSync(external), ['AGENTS.md']);
  assert.equal(fs.readFileSync(path.join(external, 'AGENTS.md'), 'utf8'), 'project instructions\n');
  assert.equal(fs.readFileSync(agentsFile, 'utf8'), original);
});

for (const directory of ['', '.agents', '.agents/skills', '.claude']) {
  test(`installation does not follow a default seat directory link at ${directory || 'workDir'}`, (t) => {
    const root = workspace(t);
    const defaults = path.join(root, 'defaults');
    const external = path.join(root, 'external-user-project');
    fs.mkdirSync(external);
    fs.writeFileSync(path.join(external, 'user-file.txt'), 'keep\n');
    const linked = path.join(defaults, 'companion', directory);
    fs.mkdirSync(path.dirname(linked), { recursive: true });
    fs.symlinkSync(external, linked, 'dir');
    const warnings = [];

    assert.doesNotThrow(() => prepareFactorySeats(defaults, null, { warn: message => warnings.push(message) }));

    assert.deepEqual(fs.readdirSync(external), ['user-file.txt'], 'no new writes in external directory');
    assert.equal(fs.readFileSync(path.join(external, 'user-file.txt'), 'utf8'), 'keep\n');
    assert.equal(fs.readlinkSync(linked), external, 'user link is not removed or retargeted');
    assert.ok(warnings.some(message => message.includes(linked) && /symlink|outside/.test(message)), warnings.join('\n'));
    if (directory) assert.ok(fs.existsSync(path.join(defaults, 'companion', 'SYSTEM.md')), 'safe files in the same seat still install');
  });
}

test('a linked workspace root is preserved without installing through it', (t) => {
  const root = workspace(t);
  const external = path.join(root, 'external');
  fs.mkdirSync(external);
  const defaults = path.join(root, 'defaults');
  fs.symlinkSync(external, defaults, 'dir');
  const warnings = [];
  assert.doesNotThrow(() => prepareFactorySeats(defaults, null, { warn: message => warnings.push(message) }));
  assert.deepEqual(fs.readdirSync(external), []);
  assert.equal(fs.readlinkSync(defaults), external);
  assert.ok(warnings.some(message => message.includes(defaults) && /symlink|outside/.test(message)));
});

test('a dangling companion directory link is preserved without recreating retired seats', (t) => {
  const root = workspace(t);
  const defaults = path.join(root, 'defaults');
  const missing = path.join(root, 'not-created');
  fs.mkdirSync(defaults);
  const linked = path.join(defaults, 'companion');
  fs.symlinkSync(missing, linked, 'dir');
  const warnings = [];
  assert.doesNotThrow(() => prepareFactorySeats(defaults, null, { warn: message => warnings.push(message) }));
  assert.equal(fs.readlinkSync(linked), missing);
  assert.equal(fs.existsSync(missing), false);
  assert.ok(warnings.some(message => message.includes(linked)));
  assert.deepEqual(fs.readdirSync(defaults), ['companion']);
});

test('upgrading a five-workspace installation preserves the roster and every retired workspace byte', (t) => {
  const root = workspace(t);
  const defaults = path.join(root, 'defaults');
  const ids = ['companion', 'architect', 'frontend', 'backend', 'auditor'];
  const agentsFile = path.join(root, 'agents.json');
  const files = new Map();
  for (const id of ids) {
    const directory = path.join(defaults, id);
    for (const relative of ['AGENTS.md', '.mousecrew/factory-seeded.json',
      ...ROLE_SKILLS.flatMap(skill => [`.agents/skills/${skill}/SKILL.md`, `.agents/skills/${skill}/references/notes.md`]),
      ...SKILLS.map(skill => `.agents/skills/${skill}/SKILL.md`)]) {
      const file = path.join(directory, relative);
      const bytes = relative === 'AGENTS.md' && id === 'frontend' ? '' : `${id}:${relative}\n`;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, relative === '.mousecrew/factory-seeded.json' ? '{"seeded":{"AGENTS.md":"old"}}\n' : bytes);
      if (id !== 'companion' || relative.includes('/skills/') && !relative.includes('/mousecrew-')) files.set(file, fs.readFileSync(file));
    }
  }
  const original = JSON.stringify({ workspaces: ids.map(id => ({ id, workDir: path.join(defaults, id) })), agents: [] }, null, 4);
  fs.writeFileSync(agentsFile, original);
  const retiredBefore = ids.slice(1).map(id => fs.readdirSync(path.join(defaults, id), { recursive: true }).sort());

  prepareFactorySeats(defaults, agentsFile);

  assert.equal(fs.readFileSync(agentsFile, 'utf8'), original);
  for (const [file, bytes] of files) assert.deepEqual(fs.readFileSync(file), bytes, file);
  assert.deepEqual(ids.slice(1).map(id => fs.readdirSync(path.join(defaults, id), { recursive: true }).sort()), retiredBefore);
  assert.equal(fs.readFileSync(path.join(defaults, 'companion', '.agents', 'skills', SKILLS[0], 'SKILL.md'), 'utf8'),
    fs.readFileSync(path.join(CONTENT, 'skills', SKILLS[0], 'SKILL.md'), 'utf8'), 'companion still receives App updates');
});

test('the lone-agent workflow lives in main-agent guidance and keeps installed workflow references', (t) => {
  const guidance = chapter('main-agent.md');
  assert.equal(fs.existsSync(path.join(MANUAL, 'solo-workflow.md')), false);
  assert.match(residentManual(), /只有你一只又要走审查.*manual\/main-agent\.md/);
  for (const phrase of ['人设了验收人就照人设的', '都填你自己', '新东西即使只有你一只',
    '只改已有的一处，不做立项和方案']) assert.ok(guidance.includes(phrase), phrase);
  for (const gate of ['复述对齐', '功能地图', '上线']) {
    assert.ok(guidance.includes(`**${gate}** ✋`), gate);
  }
  assert.match(guidance, /skill `mousecrew-auditor`/);
  const root = workspace(t);
  prepareFactorySeats(root);
  const installed = path.join(root, 'companion', '.agents', 'skills', 'mousecrew-workflow');
  for (const file of ['SKILL.md', '合同.md', '交审和裁定.md']) {
    assert.deepEqual(fs.readFileSync(path.join(installed, file)), fs.readFileSync(path.join(CONTENT, 'skills', 'mousecrew-workflow', file)));
  }
});

test('the main-agent guidance points to the sole workflow contract skeleton', () => {
  const guidance = chapter('main-agent.md');
  assert.doesNotMatch(guidance, /^【[^】]+】/m);
  assert.match(guidance, /骨架、档、范围和派前核对只照 skill `mousecrew-workflow` 的 `合同.md`/);
  const contract = fs.readFileSync(path.join(CONTENT, 'skills', 'mousecrew-workflow', '合同.md'), 'utf8');
  assert.deepEqual([...contract.matchAll(/^【([^】]+)】/gm)].map(match => match[1]),
    ['是什么', '病根', '要交的', '不做', '已排的雷', '块', '验收']);
});
