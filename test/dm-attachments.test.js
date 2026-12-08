const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const DmAttachments = require('../src/lib/dm-attachments');

function encoded(size, byte = 97) {
  return Buffer.alloc(size, byte).toString('base64');
}

test('pure attachment preparation and save reject the same inputs without writing files', t => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-validation-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const owner = new DmAttachments(workDir, 'one');
  const small = { name: 'one.txt', type: 'text/plain', data: encoded(1) };
  const inputs = [null, [null], [{ ...small, name: '' }], [{ ...small, type: 'bad' }],
    [{ ...small, data: 'bad' }], Array(DmAttachments.LIMITS.count + 1).fill(small),
    [{ ...small, data: encoded(DmAttachments.LIMITS.fileBytes + 1) }],
    [...Array(3).fill({ ...small, data: encoded(DmAttachments.LIMITS.fileBytes) }), small]];
  for (const input of inputs) {
    let failure;
    assert.throws(() => DmAttachments.prepareAttachments(input), error => { failure = error; return true; });
    assert.throws(() => owner.save(input), { statusCode: failure.statusCode, message: failure.message });
  }
  assert.equal(DmAttachments.prepareAttachments([small])[0].bytes.toString(), 'a');
  assert.deepEqual(fs.readdirSync(workDir), []);
});

test('DM attachments are sanitized, atomically stored, resolved, and prepared for delivery', (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-dm-files-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const owner = new DmAttachments(workDir, 'window-a', {
    now: () => new Date('2026-09-27T01:02:03.456Z'),
    uuid: () => 'batch-id',
  });
  const picture = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]);
  const result = owner.save([
    { name: '../../signal.png', type: 'image/png', data: picture.toString('base64') },
    { name: '..\\notes?.txt', type: 'text/plain', data: Buffer.from('secret').toString('base64') },
  ]);

  assert.deepEqual(result.records.map(({ name, type, size }) => ({ name, type, size })), [
    { name: '../../signal.png', type: 'image/png', size: picture.length },
    { name: '..\\notes?.txt', type: 'text/plain', size: 6 },
  ]);
  assert.equal(result.images.length, 1);
  assert.deepEqual(result.images[0], {
    type: 'image', data: picture.toString('base64'), mimeType: 'image/png',
  });
  for (const record of result.records) {
    assert.ok(record.path.startsWith(`${owner.root}${path.sep}`));
    assert.equal(owner.resolve(record.path), record.path);
    assert.equal(path.basename(record.path).includes('..'), false);
  }
  assert.equal(fs.readFileSync(result.records[1].path, 'utf8'), 'secret');
  assert.equal(owner.deliveryText('', result.records, true), `The user attached a file: ${result.records[1].path}`);
  assert.match(owner.deliveryText('inspect', result.records, false), /signal\.png/);

  const other = new DmAttachments(workDir, 'window-b');
  assert.equal(other.resolve(result.records[0].path), null);

  const untouched = new DmAttachments(workDir, 'invalid');
  assert.throws(() => untouched.save([
    { name: 'good.txt', type: 'text/plain', data: Buffer.from('good').toString('base64') },
    { name: 'bad.txt', type: 'text/plain', data: 'not base64' },
  ]), /must be base64/);
  assert.equal(fs.existsSync(untouched.root), false);

  owner.removeBatch(result.batchDirectory);
  assert.equal(fs.existsSync(result.batchDirectory), false);
});

test('DM attachment count, file, and message byte limits fail explicitly', (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-dm-limits-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const owner = new DmAttachments(workDir, 'window-a');
  const tiny = { name: 'tiny.bin', type: 'application/octet-stream', data: encoded(1) };

  // 个数：10 过，11 拒且是那句中文
  const atCountLimit = Array.from({ length: 10 }, (_, i) => ({ ...tiny, name: `a${i}.bin` }));
  const saved = owner.save(atCountLimit);
  assert.equal(saved.records.length, 10);
  assert.throws(() => owner.save(Array.from({ length: 11 }, () => tiny)), {
    statusCode: 400,
    message: '一条消息最多带 10 个附件，这条带了 11 个，分几条发吧。',
  });
  owner.removeBatch(saved.batchDirectory);

  // 单个：上限过，多 1 字节拒且报第几个、多大
  const atFileLimit = [{ name: 'ok.bin', type: 'application/octet-stream', data: encoded(4 * 1024 * 1024) }];
  const savedFile = owner.save(atFileLimit);
  assert.equal(savedFile.records.length, 1);
  owner.removeBatch(savedFile.batchDirectory);
  assert.throws(() => owner.save([
    { name: 'first.bin', type: 'application/octet-stream', data: encoded(1) },
    { name: 'large.bin', type: 'application/octet-stream', data: encoded((4 * 1024 * 1024) + 1) },
  ]), {
    statusCode: 400,
    message: '第 2 个文件有 4.0 MB，单个最多 4 MB。',
  });

  // 合计：正好 12 MiB 过，多 1 字节拒且报合计
  const exactTotal = owner.save([0, 1, 2].map((i) => ({
    name: `part${i}.bin`, type: 'application/octet-stream', data: encoded(4 * 1024 * 1024),
  })));
  assert.equal(exactTotal.records.length, 3);
  owner.removeBatch(exactTotal.batchDirectory);
  assert.throws(() => owner.save([
    { name: 'first.bin', type: 'application/octet-stream', data: encoded(4 * 1024 * 1024) },
    { name: 'second.bin', type: 'application/octet-stream', data: encoded(4 * 1024 * 1024) },
    { name: 'third.bin', type: 'application/octet-stream', data: encoded(4 * 1024 * 1024) },
    { name: 'extra.bin', type: 'application/octet-stream', data: encoded(1) },
  ]), {
    statusCode: 400,
    message: '这几样加起来 12.0 MB，一条最多 12 MB，分几条发吧。',
  });
  assert.deepEqual(fs.readdirSync(owner.root), []);
});

test('DM attachment roots reject symbolic-link redirection', (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-dm-roots-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-dm-outside-'));
  t.after(() => {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  const windowB = new DmAttachments(workDir, 'window-b');
  const stored = windowB.save([
    { name: 'secret.txt', type: 'text/plain', data: Buffer.from('window-b').toString('base64') },
  ]).records[0];
  const windowA = new DmAttachments(workDir, 'window-a');
  fs.symlinkSync(windowB.root, windowA.root, 'dir');
  const disguised = path.join(windowA.root, path.relative(windowB.root, stored.path));
  assert.equal(windowA.resolve(disguised), null);

  const redirectedWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-dm-redirected-'));
  t.after(() => fs.rmSync(redirectedWorkDir, { recursive: true, force: true }));
  fs.symlinkSync(outside, path.join(redirectedWorkDir, '.mousecrew'), 'dir');
  const redirected = new DmAttachments(redirectedWorkDir, 'window-a');
  assert.throws(() => redirected.save([
    { name: 'escape.txt', type: 'text/plain', data: Buffer.from('escape').toString('base64') },
  ]), /plain directories inside the workspace/);
  assert.equal(fs.existsSync(path.join(outside, 'uploads')), false);
});

test('reply files use canonical workspace files, detected image types, and existing DM limits', (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-reply-attachments-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-reply-outside-'));
  t.after(() => {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]);
  const disguised = path.join(workDir, 'picture.txt');
  fs.writeFileSync(disguised, png);
  const owner = new DmAttachments(workDir, 'window-a');

  const document = path.join(workDir, 'report.pdf');
  fs.writeFileSync(document, '%PDF-1.7\nproof');
  const saved = owner.saveWorkspaceFiles(['picture.txt', 'report.pdf']);
  assert.deepEqual(saved.records.map(({ name, type, size }) => ({ name, type, size })), [
    { name: 'picture.txt', type: 'image/png', size: png.length },
    { name: 'report.pdf', type: 'application/octet-stream', size: 14 },
  ]);
  assert.deepEqual(fs.readFileSync(saved.records[0].path), png);
  assert.match(saved.records[0].path, /picture\.txt\.png$/);
  assert.equal(fs.readFileSync(saved.records[1].path, 'utf8'), '%PDF-1.7\nproof');

  const foreign = path.join(outside, 'foreign.png');
  fs.writeFileSync(foreign, png);
  const linked = path.join(workDir, 'linked.png');
  fs.symlinkSync(foreign, linked);
  assert.throws(() => owner.saveWorkspaceFiles([foreign]), /inside the workspace/);
  assert.throws(() => owner.saveWorkspaceFiles([linked]), /inside the workspace/);

  const text = path.join(workDir, 'not-an-image.png');
  fs.writeFileSync(text, 'plain text');
  assert.doesNotThrow(() => owner.saveWorkspaceFiles([text]));
  assert.throws(() => owner.saveWorkspaceFiles([disguised], Array.from(
    { length: DmAttachments.LIMITS.count },
    () => ({ size: 1 }),
  )), {
    statusCode: 400,
    message: `一条消息最多带 ${DmAttachments.LIMITS.count} 个附件，这条带了 ${DmAttachments.LIMITS.count + 1} 个，分几条发吧。`,
  });
  assert.throws(() => owner.saveWorkspaceFiles([disguised], [{
    size: DmAttachments.LIMITS.totalBytes,
  }]), /这几样加起来 .* MB，一条最多 12 MB，分几条发吧。/);

  const large = path.join(workDir, 'large.png');
  fs.writeFileSync(large, Buffer.concat([
    png, Buffer.alloc(DmAttachments.LIMITS.fileBytes + 1 - png.length),
  ]));
  assert.throws(() => owner.saveWorkspaceFiles([large]), /第 1 个文件有 .* MB，单个最多 4 MB。/);

  const sparse = path.join(workDir, 'sparse.png');
  fs.writeFileSync(sparse, png);
  fs.truncateSync(sparse, 512 * 1024 * 1024);
  const readFileSync = fs.readFileSync;
  let wholeFileReads = 0;
  fs.readFileSync = () => {
    wholeFileReads += 1;
    throw new Error('probe stopped an unbounded whole-file read');
  };
  try {
    assert.throws(() => owner.saveWorkspaceFiles([sparse]), /第 1 个文件有 .* MB，单个最多 4 MB。/);
  } finally {
    fs.readFileSync = readFileSync;
  }
  assert.equal(wholeFileReads, 0);
});

test('reply files reject a non-regular file before opening it', (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-reply-fifo-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  // A FIFO is the strongest POSIX witness; Windows cannot make one, so a directory
  // stands in — both reach src/lib/dm-attachments.js:212 `!isFile()` and get the same error.
  const fifo = path.join(workDir, 'waiting.png');
  if (process.platform === 'win32') fs.mkdirSync(fifo);
  else execFileSync('mkfifo', [fifo]);
  const resolvedFifo = fs.realpathSync(fifo);
  const owner = new DmAttachments(workDir, 'window-a');
  const openSync = fs.openSync;
  let fifoOpens = 0;
  fs.openSync = (target, ...args) => {
    if (target === resolvedFifo) {
      fifoOpens += 1;
      throw new Error('probe stopped a blocking FIFO open');
    }
    return openSync(target, ...args);
  };
  try {
    assert.throws(() => owner.saveWorkspaceFiles([fifo]), /must be a file inside the workspace/);
  } finally {
    fs.openSync = openSync;
  }
  assert.equal(fifoOpens, 0);
});

test('rootFor returns the same root the instance resolves against, null for missing or symlinked roots', (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-dm-rootfor-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  // 根还没建 → null
  assert.equal(DmAttachments.rootFor(workDir, 'window-a'), null);
  // 建了根 → 和实例用的是同一个目录（realpath 后的）
  const owner = new DmAttachments(workDir, 'window-a', {
    now: () => new Date('2026-09-27T01:02:03.456Z'),
    uuid: () => 'batch-id',
  });
  owner.save([{ name: 'note.txt', type: 'text/plain', data: Buffer.from('hi').toString('base64') }]);
  const root = DmAttachments.rootFor(workDir, 'window-a');
  assert.equal(root, owner.root);
  assert.equal(root, path.join(fs.realpathSync(workDir), '.mousecrew', 'uploads', 'window-a'));
  // 根被换成软链 → null
  const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-dm-rootfor-x-'));
  t.after(() => fs.rmSync(otherDir, { recursive: true, force: true }));
  fs.rmSync(root, { recursive: true });
  fs.symlinkSync(otherDir, root);
  assert.equal(DmAttachments.rootFor(workDir, 'window-a'), null);
});

test('stored image records carry the pixel size read from the header; other files and unreadable images do not', (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-dm-sizes-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const store = new DmAttachments(workDir, 'window-a');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAUAAAADCAIAAADUVFKvAAAAFElEQVR4nGM8oaHBgASYGFABOh8AM7ABHoy1708AAAAASUVORK5CYII=', 'base64');
  const signatureOnly = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]);
  const sent = store.save([
    { name: 'shot.png', type: 'image/png', data: png.toString('base64') },
    { name: 'stub.png', type: 'image/png', data: signatureOnly.toString('base64') },
    { name: 'cut.png', type: 'image/png', data: png.subarray(0, 24).toString('base64') },
    { name: 'notes.txt', type: 'text/plain', data: Buffer.from('hi').toString('base64') },
  ]);
  assert.deepEqual(sent.records.map(({ name, size, width, height }) => ({ name, size, width, height })), [
    { name: 'shot.png', size: 77, width: 5, height: 3 },
    { name: 'stub.png', size: 9, width: undefined, height: undefined },
    { name: 'cut.png', size: 24, width: undefined, height: undefined },
    { name: 'notes.txt', size: 2, width: undefined, height: undefined },
  ]);
  for (const record of sent.records.slice(1)) {
    assert.equal(Object.hasOwn(record, 'width') || Object.hasOwn(record, 'height'), false, record.name);
  }

  fs.writeFileSync(path.join(workDir, 'reply.png'), png);
  const replied = store.saveWorkspaceFiles(['reply.png']);
  assert.deepEqual(replied.records.map(({ width, height }) => ({ width, height })), [{ width: 5, height: 3 }]);
});
