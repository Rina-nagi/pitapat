// 工单 CLI 的底：服务器在哪、令牌怎么读、HTTP 怎么打、命令行参数怎么拆。
// 归 bin/mousecrew.js 用，服务器不引它。

class CliError extends Error {}

const fs = require('fs');
const path = require('path');
const os = require('os');
const shellQuote = require('./shell-quote');
const getWindowsPrivateFiles = require('../../kit/core/private-file/getWindowsPrivateFiles');
const PrivateFileError = require('../../kit/core/private-file/PrivateFileError');

function expandTilde(p) {
  if (p === '~') return os.homedir();
  if (typeof p === 'string' && p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function loadClientConfig() {
  const base = process.env.MOUSECREW_ROOT || process.cwd();
  let cfg = {};
  const cfgPath = process.env.MOUSECREW_CONFIG || path.join(base, 'config.json');
  try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch { /* fall back to env */ }

  const url = process.env.MOUSECREW_URL
    || `http://${cfg.host || '127.0.0.1'}:${cfg.port || 8787}`;

  let token = process.env.MOUSECREW_TOKEN || null;
  if (!token) {
    const tokenFile = expandTilde(cfg.tokenFile || '~/.config/mousecrew/auth.json');
    try {
      if (process.platform === 'win32') {
        getWindowsPrivateFiles().assert(tokenFile);
      } else {
        const st = fs.statSync(tokenFile);
        if (st.mode & 0o077) {
          throw new CliError(`${tokenFile} is group/world readable (want 0600) — refusing to use it`);
        }
      }
      token = JSON.parse(fs.readFileSync(tokenFile, 'utf8')).token;
    } catch (e) {
      if (e instanceof CliError) throw e;
      if (process.platform === 'win32' && e instanceof PrivateFileError) throw new CliError(e.message);
      throw new CliError(`no token: set MOUSECREW_TOKEN or create ${tokenFile} (mode 0600) with {"token":"..."}`);
    }
  }
  return { url, token };
}

function flags(argv, { repeatable = [] } = {}) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--void') out.void = true;
    else if (a.startsWith('--')) {
      const next = argv[i + 1];
      const value = next && !next.startsWith('--') && next !== '-s' && next !== '-p' ? argv[++i] : true;
      const key = a.slice(2);
      if (key === 'to' || repeatable.includes(key)) (out[key] ??= []).push(value);
      else out[key] = value;
    }
    else if (a === '-s') out.actor = argv[++i];
    else if (a === '-p') out.project = argv[++i];
    else out._.push(a);
  }
  return out;
}

async function readStdin() {
  let text = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

function forceReason(f) {
  if (f.force !== undefined && (typeof f.force !== 'string' || !f.force.trim())) throw new CliError('需要 --force "理由"');
  return typeof f.force === 'string' ? f.force.trim() : undefined;
}

function advanceDelivery(f) {
  const d = {};
  if (f.tier !== undefined) d.tier = f.tier;
  if (f.type !== undefined) d.types = f.type;
  if (f['handled-to'] !== undefined) d.handled_to = f['handled-to'];
  if (f.repo) {
    d.repos = f.repo.map((spec) => {
      const cut = String(spec).split(':');
      const [name, base, head] = cut;
      const tree = cut.length > 3 ? cut.slice(3).join(':') : undefined;
      if (!name || !base || !head) throw new CliError('--repo 要写 name:base:head[:tree]，你写的是「' + spec + '」');
      return { name, base, head, ...(tree ? { tree } : {}) };
    });
  }
  if (f.bug !== undefined) d.bug = f.bug;
  if (f.samples !== undefined) d.samples = f.samples;
  return Object.keys(d).length ? d : undefined;
}

const USAGE = `mousecrew — drive the work board

  list [-p project] [--assignee X] [--status S]
                                          list orders
  projects                                list configured projects
  show <id>                               one order with its timeline and agent logs
  create [-p project] --title "..." [--assignee X] [--repo R] [--desc "..."] [-s me]
  start <id> [-s me]                      draft -> in_progress
  dispatch <id> [--assignee X] [-s me]    draft -> assigned and notify the assignee
  accept <id> -s me                       accept assigned work, review, or rework
  advance <id> [-s me] [--commit SHA] [--branch B] [--force "理由"] ["note"]
                                          move to the next state in the lane
     交审抬头走参数（note 只写正文）：--tier 轻|中|重 · --type 修bug|界面|普通（可多次） ·
       --handled-to "C-003" · --repo name:base:head[:tree]（可多次） · --bug/--samples（修bug/界面必带）
  delivery <id> -s me --commit SHA [--branch B] [--force "理由"] "为什么换"
                                          审计冻结前替换候选提交
  audit-pass <id> [-s me] --rev N ["note"]
  merged <id> [-s me] --rev N [--no-restart] ["note"]
  audit-fail <id> [-s me] --rev N "reason"
  unfreeze <id> -s me --reason "why"       withdraw review and return it for changes
  pause <id> [-s me] --blocked-by <id> "why"
  resume <id> [-s me]
  cancel <id> [-s me] [--void] "why"      cancel work; --void closes work in review
  restart-done [id ...] [-s me]           close named orders, or everything waiting on a restart
  comment <id> [-s me] [--to name ...] "text"
  say [--as name] [--room id] [--to id-or-name ...] [--no-redispatch] "text"
                                          post to the group or a meeting
  meeting request --topic "..." --members a,b [--reason "..."] --as self
                                          request a human-approved meeting
  meeting end <id> --conclusion "..." [--as name]
                                          end and archive a meeting
  dm --to <agent> "text"                      message one agent
  reply --as <agent> "text"                   answer a direct message
  identity <agent> [--window ref]              claim this window for a crew member
  session-record --as <agent> [--window ref]   record SessionStart JSON from stdin
  session-activity --as <agent> busy|idle       record hook activity JSON from stdin
  rotate <agent>                               rotate after current, queued, approval, and background work
  rotate <agent> --force                       emergency: open an empty session now, no handoff is written
  status                                      every agent's state

Threads — work you can put down and pick back up (see docs/ENGINEERING.md#threads):
  thread list [--owner who] [--space public|private] [--all] [--limit N] [--cursor C] [--status S]
  thread show <name> [--discussion]
  thread new <name> --owner who [--space public|private] --project P [--map-item N] [--goal "..."] [--next "..."] [--prev <name>]
                                          public main requires project; map item is optional
  thread set <name> <field> "value"       owner|status|space|goal|next|blocked_by|needs_human|prev|project
  thread plan <name> "one per line"       rewrite the plan; ticks follow the text
  thread uncheck <name> <n>               n counts from 1
  thread log <name> --who X --what "..." (--check N --evidence "..." | --plan "..." | --no-plan-change)
  thread promote <name> [--who X] [--design-doc P | --project P --map-item N] [--plan-items "one per line"] [--next "..."]
  thread demote <name> [--who X] --why "..."
  thread start <name>
  thread tick <name> [--note "..."]
  thread done <name> [--note "..."]
  thread finish <name> --snapshot "..."   public thread's road to done
  thread archive <name> [--why "..."] [--undo]          soft delete; history stays

Config: MOUSECREW_URL / MOUSECREW_TOKEN, or ./config.json + its tokenFile.`;

function createBody(f) {
  const actor = f.actor || 'cli';
  const assignee = f.assignee || f.actor || null;
  return {
    actor, assignee,
    body: {
      title: f.title, description: f.desc || null,
      assignee, repo: f.repo || null, project_id: f.project || null, actor,
    },
  };
}

// 列表只走按页那支：没带 --limit 就按默认一页 50 问，整份读的门会拒不带页参数的。
function listQuery(f) {
  const q = [`limit=${encodeURIComponent(f.limit === undefined ? 50 : f.limit)}`];
  if (f.cursor) q.push(`cursor=${encodeURIComponent(f.cursor)}`);
  if (f.project) q.push(`project_id=${encodeURIComponent(f.project)}`);
  if (f.assignee) q.push(`assignee=${encodeURIComponent(f.assignee)}`);
  if (f.status) q.push(`status=${encodeURIComponent(f.status)}`);
  return '/api/orders' + (q.length ? '?' + q.join('&') : '');
}

function orderPageLines(f, page) {
  const rows = Array.isArray(page) ? page : page?.orders;
  if (!Array.isArray(rows)) throw new CliError(`the answer is not an order page: ${JSON.stringify(page)}`);
  const lines = rows.map(o => `  ${o.id.padEnd(10)} ${String(o.status).padEnd(16)} ${String(o.assignee || '-').padEnd(12)} ${o.repo ? '[' + o.repo + '] ' : ''}${o.title}`);
  lines.push(`  (${rows.length} orders)`);
  if (!Array.isArray(page) && page.nextCursor) {
    const keys = ['limit', 'project', 'assignee', 'status'].filter(key => f[key] !== undefined).map(key => `--${key} "${f[key]}"`).join(' ');
    lines.push(`  还有下一页：mousecrew list ${keys ? keys + ' ' : ''}--cursor "${page.nextCursor}"`);
  }
  return lines;
}

function threadListQuery(f) {
  const query = new URLSearchParams({ limit: String(f.limit === undefined ? 50 : f.limit) });
  for (const key of ['owner', 'space', 'limit', 'cursor', 'status']) {
    if (f[key] !== undefined) query.set(key, String(f[key]));
  }
  if (f.all) query.set('archived', 'all');
  return `/api/threads?${query}`;
}

function threadPageLines(f, page) {
  if (!Array.isArray(page?.threads)) throw new CliError(`the answer is not a thread page: ${JSON.stringify(page)}`);
  const lines = [];
  for (const th of page.threads) {
    const plan = th.plan?.length ? `${th.plan.filter(p => p.done).length}/${th.plan.length}`
      : th.progress?.total ? `${th.progress.done}/${th.progress.total}` : '-';
    const mark = th.archived ? ' (archived)' : '';
    lines.push(`  ${String(th.status).padEnd(8)} ${String(th.owner).padEnd(10)} ${String(plan).padEnd(6)} ${th.name}${mark}`);
    if (th.next) lines.push(`  ${' '.repeat(26)}↳ ${th.next}`);
  }
  lines.push(`  (${page.threads.length} threads)`);
  if (page.nextCursor) {
    const keys = ['owner', 'space', 'limit', 'status'].filter(key => f[key] !== undefined)
      .map(key => `--${key} ${shellQuote(f[key])}`);
    if (f.all) keys.push('--all');
    lines.push(`  还有下一页：mousecrew thread list ${keys.length ? keys.join(' ') + ' ' : ''}--cursor ${shellQuote(page.nextCursor)}`);
  }
  return lines;
}

function transitionBody(f, extra) {
  return { actor: f.actor || 'cli', ...extra };
}

function sayRequest(f) {
  const text = f._.join(' ');
  if (!text) throw new CliError('need "text"');
  const sender = f.as || process.env.MOUSECREW_ME || 'cli';
  if (f.room) {
    if (f.to) throw new CliError('--to picks group recipients; it cannot be combined with --room');
    return { route: `/api/meetings/${encodeURIComponent(f.room)}/post`, body: { sender, content: text }, room: true };
  }
  return {
    route: '/api/group/post',
    body: { sender, content: text, reDispatch: !f['no-redispatch'], ...(f.to ? { to: f.to } : {}) },
    room: false,
  };
}

module.exports = { CliError, flags, readStdin, loadClientConfig, forceReason, advanceDelivery, USAGE, createBody, listQuery, orderPageLines, threadListQuery, threadPageLines, sayRequest };
