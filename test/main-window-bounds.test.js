'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const MainWindowBounds = require('../desktop/main/MainWindowBounds');

const LAPTOP = { x: 0, y: 25, width: 1280, height: 745 };
const LEFT_MONITOR = { x: -2560, y: 0, width: 2560, height: 1415 };

function screen(...areas) {
  return { getPrimaryDisplay: () => ({ workArea: areas[0] }), getAllDisplays: () => areas.map(workArea => ({ workArea })) };
}

function withFile(t, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'main-window-bounds-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'main-window-bounds.json');
  if (content !== undefined) fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  return file;
}

class FakeWindow extends EventEmitter {
  constructor({ x, y, width, height }, extra = { width: 0, height: 0 }) {
    super();
    Object.assign(this, { x, y, width, height, extra, maximized: false, fullScreen: false });
  }
  getBounds() { return { x: this.x, y: this.y, width: this.width + this.extra.width, height: this.height + this.extra.height }; }
  getContentBounds() { return { x: this.x, y: this.y + this.extra.height, width: this.width, height: this.height }; }
  getPosition() { return [this.x, this.y]; }
  getContentSize() { return [this.width, this.height]; }
  setContentSize(width, height) { Object.assign(this, { width, height }); }
  setPosition(x, y) { Object.assign(this, { x, y }); }
  isMaximized() { return this.maximized; }
  isFullScreen() { return this.fullScreen; }
  isMinimized() { return false; }
  maximize() { this.maximized = true; }
}

test('a first launch fills a small screen and caps at 1440×900 centred on a big one', t => {
  const laptop = new MainWindowBounds({ file: withFile(t), screen: screen(LAPTOP) }).open();
  assert.deepEqual([laptop.x, laptop.y, laptop.width, laptop.height, laptop.minWidth, laptop.minHeight], [0, 25, 1280, 745, 960, 600]);
  const big = new MainWindowBounds({ file: withFile(t), screen: screen(LEFT_MONITOR) }).open();
  assert.deepEqual([big.x, big.y, big.width, big.height], [-2560 + 560, 258, 1440, 900]);
  const tiny = new MainWindowBounds({ file: withFile(t), screen: screen({ x: 0, y: 0, width: 900, height: 560 }) }).open();
  assert.deepEqual([tiny.width, tiny.height, tiny.minWidth, tiny.minHeight], [900, 560, 900, 560], 'the floor never exceeds the screen');
});

test('a saved window reopens where it was; a lost screen falls back to the first-launch size and a half-off window is pulled back in', t => {
  const saved = { x: -2000, y: 100, width: 1100, height: 700, maximized: true };
  const both = new MainWindowBounds({ file: withFile(t, saved), screen: screen(LAPTOP, LEFT_MONITOR) }).open();
  assert.deepEqual([both.x, both.y, both.width, both.height, both.maximized], [-2000, 100, 1100, 700, true]);
  const unplugged = new MainWindowBounds({ file: withFile(t, saved), screen: screen(LAPTOP) }).open();
  assert.deepEqual([unplugged.x, unplugged.y, unplugged.width, unplugged.height, unplugged.maximized], [0, 25, 1280, 745, false]);
  const halfOff = new MainWindowBounds({ file: withFile(t, { x: 900, y: 600, width: 1000, height: 650, maximized: false }), screen: screen(LAPTOP) }).open();
  assert.deepEqual([halfOff.x, halfOff.y, halfOff.width, halfOff.height], [280, 120, 1000, 650]);
  const tooSmall = new MainWindowBounds({ file: withFile(t, { x: 10, y: 30, width: 400, height: 300, maximized: false }), screen: screen(LAPTOP) }).open();
  assert.deepEqual([tooSmall.width, tooSmall.height], [960, 600]);
});

test('an unreadable or malformed file counts as never saved', t => {
  for (const content of ['{broken', { x: 0, y: 0, width: 'wide', height: 600, maximized: false }, { x: 0, y: 0, width: 1000, height: 700 }, null]) {
    const placement = new MainWindowBounds({ file: withFile(t, content === null ? undefined : content), screen: screen(LAPTOP) }).open();
    assert.deepEqual([placement.width, placement.height, placement.maximized], [1280, 745, false], JSON.stringify(content));
  }
});

test('closing remembers the last normal size: maximized comes back maximized, full screen comes back as the size before it', t => {
  const file = withFile(t), bounds = new MainWindowBounds({ file, screen: screen(LAPTOP) });
  const window = new FakeWindow(bounds.open());
  bounds.track(window, bounds.open());
  Object.assign(window, { x: 40, y: 60, width: 1100, height: 680 }); window.emit('resized');
  Object.assign(window, { x: 0, y: 0, width: 1280, height: 800, fullScreen: true }); window.emit('resized');
  window.emit('close');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { x: 40, y: 60, width: 1100, height: 680, maximized: false });
  const again = new FakeWindow(bounds.open());
  bounds.track(again, bounds.open());
  Object.assign(again, { x: 0, y: 25, width: 1280, height: 745, maximized: true });
  again.emit('close');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { x: 40, y: 60, width: 1100, height: 680, maximized: true });
  const reopened = new FakeWindow(bounds.open());
  bounds.track(reopened, bounds.open());
  assert.equal(reopened.maximized, true);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['main-window-bounds.json'], 'no temporary file is left behind');
});

test('a frame thicker than the content (Windows title bar) is shrunk until the whole window fits the screen', t => {
  const bounds = new MainWindowBounds({ file: withFile(t), screen: screen(LAPTOP) }), placement = bounds.open();
  const window = new FakeWindow(placement, { width: 16, height: 39 });
  bounds.track(window, placement);
  const frame = window.getBounds();
  assert.ok(frame.x >= LAPTOP.x && frame.y >= LAPTOP.y && frame.x + frame.width <= LAPTOP.x + LAPTOP.width && frame.y + frame.height <= LAPTOP.y + LAPTOP.height, JSON.stringify(frame));
});
