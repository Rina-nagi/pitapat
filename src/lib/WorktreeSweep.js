const fs = require('node:fs');
const path = require('node:path');
const runCommand = require('./run-command');
const { isInside } = require('./path-boundary');
const { readDeviceResources } = require('./device-resources');
const { encodeCursor, decodeCursor, pageLimit } = require('./list-page');

const { judgeOrders, normalizeOrderId, orderIdOfText } = require('./worktree-sweep-orders');
const REASONS = { main_tree: '主树', locked: '锁着', no_order: '连不上单', out_of_scope: '不是这几张单',
  not_landed: '单没落地', too_recent: '没满一天', recent_activity: '3 天内动过', moved_order: '单已搬家，保留旧号工作树', in_use: '在用', no_remote: '没有远端', dirty: '有改动',
  not_pushed: '没推', git_refused: 'git 拒了', missing: '只剩登记', eligible: '满足清理条件',
  half_removed: '上次删到一半', removed: '已删', pruned: '空登记已清' };

class WorktreeSweep {
  constructor({ repos, orders, prefixes, movedOrders, movedPrefixes, activeDirectories, dataDir, logbook, now = Date.now, limits = {} }) {
    Object.assign(this, { repos, orders, prefixes, movedOrders, movedPrefixes, activeDirectories, dataDir, logbook, now });
    this.limits = { git: 15000, remove: 5 * 60 * 1000, ...limits };
    this.recoveryFile = path.join(dataDir, 'worktree-sweep-recovery.jsonl');
    this.stopped = false;
  }

  stop() { this.stopped = true; }

  async git(repo, ...args) {
    const { timeout = this.limits.git } = typeof args.at(-1) === 'object' ? args.pop() : {};
    const env = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'LANG'].filter(key => process.env[key])
      .map(key => [key, process.env[key]]));
    env.GIT_OPTIONAL_LOCKS = '0';
    try {
      const { stdout } = await runCommand('git', ['-C', repo, ...args], { timeout, maxBuffer: 8 * 1024 * 1024, env });
      return stdout;
    } catch (error) {
      throw new Error(error.killed ? 'git 超时' : (error.stderr?.trim() || `git 失败（${error.code}）`));
    }
  }

  async context() {
    // 读单在读 cwd 前面：cwd 那一下可能踩到正在变的单，整趟判定要用先取的那份快照。
    // 扫仓和读 cwd 一起出去：cwd 不排在扫仓后面（扫仓慢的仓不该拖住「此刻在用哪些目录」这一问），
    // 而 ids 批次的读单在 cwd 发起前就排定了顺序——cwd 回来时单已经读完了。
    const prefixes = await this.orderPrefixes();
    const scanning = this.scanAll(await this.repos());
    const directoriesPromise = this.currentDirectories();
    // 先在旁边挂一个空接管，拒绝等到真正 await 它的地方抛：扫仓和读单那段之间 cwd 读坏了
    // 不该算没人管的拒绝把进程打翻。
    directoriesPromise.catch(() => {});
    const scanned = await scanning;
    const ids = [...new Set(scanned.pending.flatMap(({ tree }) => this.orderIds(tree, prefixes)))];
    const ordersById = ids.length ? await this.ordersFor(ids) : new Map();
    return { prefixes, scanned, ordersById, directories: await directoriesPromise, recorded: this.recorded() };
  }

  // 前缀只认项目列表里的（本机或家那台），不认从单号里猜。
  async orderPrefixes() {
    if (!this.prefixes) return [];
    let prefixes;
    try { prefixes = await this.prefixes(); } catch { throw new Error('读不到项目列表，这一趟不再删除，也不清空登记'); }
    const moved = this.movedPrefixes ? await this.movedPrefixes() : [];
    if (!Array.isArray(prefixes) || prefixes.some(value => typeof value !== 'string' || !value)) {
      throw new Error('项目列表的回话读不懂，这一趟不再删除，也不清空登记');
    }
    return [...new Set([...prefixes, ...moved].map(value => value.toUpperCase()))];
  }

  // 单只按树里认出来的 ids 一批批读：整份列表的门已经关了，这条口不读整份。
  async ordersFor(ids) {
    let orders;
    try { orders = await this.orders(ids); } catch { throw new Error('读不到单，这一趟不再删除，也不清空登记'); }
    if (!Array.isArray(orders) || orders.some(row => !row || typeof row.id !== 'string' || typeof row.status !== 'string')) {
      throw new Error('单的回话读不懂，这一趟不再删除，也不清空登记');
    }
    const byId = new Map();
    for (const row of orders) {
      const key = orderIdOfText(row.id);
      if (key) byId.set(key, row);
    }
    return byId;
  }

  recorded() {
    let text = '';
    try { text = fs.readFileSync(this.recoveryFile, 'utf8'); } catch { return []; }
    return text.split('\n').flatMap(line => {
      try { const row = JSON.parse(line); return typeof row?.path === 'string' && typeof row.head === 'string' ? [row] : []; }
      catch { return []; }
    });
  }

  async currentDirectories() {
    let directories;
    try { directories = await this.activeDirectories(); } catch { throw new Error('读不出此刻在用的目录，这一趟不再删除'); }
    if (!Array.isArray(directories) || !directories.length
        || directories.some(directory => typeof directory !== 'string' || !path.isAbsolute(directory))) {
      throw new Error('读不出此刻在用的目录，这一趟不再删除');
    }
    return directories.map(directory => {
      try { return fs.realpathSync(directory); } catch { return path.resolve(directory); }
    });
  }

  orderIds(tree, prefixes) {
    if (!prefixes.length) return [];
    const pattern = new RegExp(`(?:^|[^A-Za-z0-9])(${prefixes.join('|')})[-_]?(\\d+)(?!\\d)`, 'gi');
    const names = `${path.basename(tree.path)} ${tree.branch || ''}`;
    return [...new Set([...names.matchAll(pattern)].map(match => normalizeOrderId(match[1], match[2])))];
  }

  async trees(repo) {
    const raw = await this.git(repo, 'worktree', 'list', '--porcelain', '-z');
    return raw.split('\0\0').filter(Boolean).map(block => {
      const row = {};
      for (const field of block.split('\0').filter(Boolean)) {
        const at = field.indexOf(' ');
        const key = at === -1 ? field : field.slice(0, at);
        const value = at === -1 ? true : field.slice(at + 1);
        if (key === 'worktree') row.path = process.platform === 'win32' ? path.normalize(value) : value;
        else row[key] = value;
      }
      return row;
    });
  }

  async judge(tree, main, context, { source, orderIds }) {
    const row = { path: tree.path, repo: main, head: tree.HEAD, branch: tree.branch?.replace(/^refs\/heads\//, '') || 'detached',
      orders: this.orderIds(tree, context.prefixes), action: 'keep', reason: '' };
    const keep = (reason) => ({ ...row, reason });
    if (tree.path === main || tree.bare) return keep('main_tree');
    if (tree.locked) return keep('locked');
    const missing = !fs.existsSync(tree.path);
    if (!missing && (!fs.lstatSync(tree.path).isDirectory()
        || !fs.lstatSync(path.join(tree.path, '.git')).isFile())) return keep('main_tree');
    const orderReason = await judgeOrders(this, tree, row, context, { source, orderIds }, missing);
    if (orderReason) return keep(orderReason);
    if (!missing && context.directories.some(cwd => isInside(fs.realpathSync(tree.path), cwd))) return keep('in_use');
    if (!(await this.git(main, 'remote')).trim()) return keep('no_remote');
    if (missing) {
      if (!(await this.git(main, 'for-each-ref', '--contains', tree.HEAD, 'refs/remotes')).trim()) return keep('not_pushed');
      return { ...row, action: 'prune', reason: 'missing' };
    }
    const tracked = (await this.git(tree.path, 'ls-files', '-z', '--', 'node_modules', 'desktop/node_modules')).split('\0');
    row.dependencies = ['node_modules', 'desktop/node_modules'].filter(name => {
      try {
        if (name.includes('/') && !fs.lstatSync(path.dirname(path.join(tree.path, name))).isDirectory()) return false;
        return !tracked.includes(name) && fs.lstatSync(path.join(tree.path, name)).isSymbolicLink();
      }
      catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    });
    const status = (await this.git(tree.path, 'status', '--porcelain', '--untracked-files=normal', '-z')).split('\0').filter(Boolean);
    const deleted = status.some(line => line.startsWith(' D ')) && status.every(line => /^( D|\?\?) /.test(line));
    if (!deleted && status.some(line => !line.startsWith('?? '))) return keep('dirty');
    const untracked = (await this.git(tree.path, 'ls-files', '--others', '--exclude-standard', '-z')).split('\0').filter(Boolean);
    if (untracked.some(name => !row.dependencies.includes(name))) return keep('dirty');
    row.head = (await this.git(tree.path, 'rev-parse', 'HEAD')).trim();
    const half = row.orders.length && deleted && context.recorded.some(item => item.path === tree.path && item.head === row.head);
    if (deleted && !half) return keep('dirty');
    if (!(await this.git(main, 'for-each-ref', '--contains', row.head, 'refs/remotes')).trim()) return keep('not_pushed');
    return { ...row, action: 'remove', reason: half ? 'half_removed' : 'eligible' };
  }

  async scanAll(repos) {
    const scanned = { repos: 0, pending: [], errors: [] };
    const seen = new Set();
    for (const repo of repos) {
      try {
        const trees = await this.trees(repo);
        if (!trees.length) throw new Error('git 没回工作树');
        const main = trees[0].path;
        if (seen.has(main)) continue;
        seen.add(main);
        scanned.repos += 1;
        for (const tree of trees) scanned.pending.push({ tree, main });
      } catch (error) {
        scanned.errors.push({ repo, reason: 'git_refused', detail: error.message });
      }
    }
    return scanned;
  }

  async inspect(options, context) {
    const scanned = context.scanned ?? await this.scanAll(await this.repos());
    const results = { repos: scanned.repos, rows: [], errors: scanned.errors, recoveryFile: this.recoveryFile };
    for (const { tree, main } of scanned.pending) {
      try { results.rows.push(await this.judge(tree, main, context, options)); }
      catch (error) { results.rows.push({ path: tree.path, repo: main, action: 'keep', reason: 'git_refused', detail: error.message }); }
    }
    return results;
  }

  present(result) {
    return { ...result, rows: result.rows.map(row => ({ ...row, why: REASONS[row.reason] || row.reason })) };
  }

  async preview() {
    try {
      return this.present(await this.inspect({ source: 'manual' }, await this.context()));
    } catch (error) {
      if (!this.stopped) this.logbook?.append({ kind: 'worktree-sweep', level: 'warn', text: `工作树只读判定失败：${error.message}` });
      throw error;
    }
  }

  // The HTTP shape of a preview: only the rows to remove, the kept ones behind kept=1.
  async previewPage(query = {}) {
    return this.view(await this.preview(), query);
  }

  // 默认只回要删 / 要清登记的行：留着的树的量跟着仓里有多少树涨，按页才给。
  view(result, { kept, limit, cursor } = {}) {
    const pending = result.rows.filter(row => ['remove', 'prune'].includes(row.action));
    const keptRows = result.rows.filter(row => !['remove', 'prune'].includes(row.action));
    const out = { ...result, keptCount: keptRows.length, nextCursor: null };
    if (!['1', 'true', 'yes'].includes(String(kept))) return { ...out, rows: pending };
    const size = pageLimit(limit);
    const sorted = [...keptRows].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const after = decodeCursor(cursor);
    if (cursor !== undefined && (!after || typeof after.path !== 'string')) {
      const error = new Error('invalid cursor');
      error.statusCode = 400;
      error.body = { code: 'invalid_cursor' };
      throw error;
    }
    const rest = after?.path ? sorted.filter(row => row.path > after.path) : sorted;
    const page = rest.slice(0, size);
    return { ...out, rows: page, nextCursor: rest.length > size ? encodeCursor({ path: page[page.length - 1].path }) : null };
  }

  recovery(row, source) {
    const fd = fs.openSync(this.recoveryFile, 'a', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify({ at: new Date(this.now()).toISOString(), path: row.path,
        head: row.head, branch: row.branch, repo: row.repo, orders: row.orders, source }) + '\n');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
  }

  // 删除前的那一刻把 cwd 和树都重看一遍再判一次：用上车时取的同一份单，
  // 树本身要还是那一棵（path 对上）。
  async removeOne(candidate, context, directories, options) {
    const current = (await this.trees(candidate.repo)).find(tree => tree.path === candidate.path);
    if (!current) return { row: { ...candidate, action: 'keep', reason: 'missing' } };
    const row = await this.judge(current, candidate.repo, { ...context, directories }, options);
    if (!['remove', 'prune'].includes(row.action) || this.stopped) return { row };
    const missing = row.action === 'prune';
    if (!missing) {
      try { this.recovery(row, options.source); }
      catch { return { row, stopped: '恢复清单写不进去，这一棵不删，这一趟停止' }; }
      for (const name of row.dependencies) fs.unlinkSync(path.join(row.path, name));
    }
    const force = row.reason === 'half_removed' ? ['--force'] : [];
    await this.git(row.repo, 'worktree', 'remove', ...force, row.path, { timeout: this.limits.remove });
    row.action = missing ? 'pruned' : 'removed';
    if (!force.length) row.reason = row.action;
    return { row };
  }

  async sweep({ source, orderIds } = {}) {
    const before = readDeviceResources({ directory: this.dataDir }).disk?.freeBytes ?? null;
    let result = { repos: 0, rows: [], errors: [], recoveryFile: this.recoveryFile };
    let stopped = '';
    try {
      const context = await this.context();
      result = await this.inspect({ source, orderIds }, context);
      for (let index = 0; index < result.rows.length; index += 1) {
        if (this.stopped) { stopped = '后台正在退出，不再删除'; break; }
        const candidate = result.rows[index];
        if (!['remove', 'prune'].includes(candidate.action)) continue;
        let directories;
        try { directories = await this.currentDirectories(); }
        catch { stopped = '读不出此刻在用的目录，这一趟不再删除'; break; }
        if (this.stopped) { stopped = '后台正在退出，不再删除'; break; }
        try {
          const outcome = await this.removeOne(candidate, context, directories, { source, orderIds });
          if (outcome.stopped) { stopped = outcome.stopped; break; }
          result.rows[index] = outcome.row;
        } catch (error) {
          result.rows[index] = { ...result.rows[index], action: 'keep', reason: 'git_refused', detail: error.message };
        }
      }
    } catch (error) { stopped = error.message; }
    const after = readDeviceResources({ directory: this.dataDir }).disk?.freeBytes ?? null;
    const removed = result.rows.filter(row => row.action === 'removed').length;
    const pruned = result.rows.filter(row => row.action === 'pruned').length;
    const reasons = {};
    for (const row of result.rows.filter(row => !['removed', 'pruned'].includes(row.action))) reasons[row.reason] = (reasons[row.reason] || 0) + 1;
    const outcome = this.present({ ...result, removed, pruned, before, after, stopped: stopped || null });
    if (this.stopped) return outcome;
    this.logbook?.append({ kind: 'worktree-sweep', level: stopped || result.errors.length ? 'warn' : 'info',
      text: `工作树清理（${source}）：扫了 ${result.repos} 个仓 ${result.rows.length} 棵树，删了 ${removed} 棵，清了 ${pruned} 棵空登记；盘剩余 ${before}→${after} 字节；跳过 ${Object.entries(reasons).map(([key, count]) => `${REASONS[key] || key} ${count}`).join('、') || '0'}${result.errors.length ? `；读不了 ${result.errors.length} 个仓` : ''}${!result.repos ? '；没有要扫的仓' : ''}${stopped ? `；${stopped}` : ''}` });
    for (const row of result.rows.filter(row => row.reason === 'dirty' && row.orders?.length)) {
      this.logbook?.append({ kind: 'worktree-sweep', level: 'warn', text: `单已落地但有改动，留着：${row.path}` });
    }
    for (const row of result.rows.filter(row => row.reason === 'half_removed' && row.action === 'removed')) {
      this.logbook?.append({ kind: 'worktree-sweep', level: 'info', text: `上次删到一半，这次补删：${row.path}` });
    }
    for (const row of result.rows.filter(row => row.reason === 'git_refused')) {
      this.logbook?.append({ kind: 'worktree-sweep', level: 'warn', text: `git 没做成，这一棵留着、下一趟再看：${row.path}（${row.detail}）` });
    }
    for (const error of result.errors) this.logbook?.append({ kind: 'worktree-sweep', level: 'warn', text: `仓读不了，跳过：${error.repo}（${error.detail}）` });
    return outcome;
  }
}

module.exports = WorktreeSweep;
