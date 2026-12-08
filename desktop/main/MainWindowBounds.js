const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MIN_WIDTH = 960;
const MIN_HEIGHT = 600;
const FIRST_WIDTH = 1440;
const FIRST_HEIGHT = 900;

const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

function overlap(rect, area) {
  const width = Math.min(rect.x + rect.width, area.x + area.width) - Math.max(rect.x, area.x);
  const height = Math.min(rect.y + rect.height, area.y + area.height) - Math.max(rect.y, area.y);
  return width > 0 && height > 0 ? width * height : 0;
}

function validSaved(value) {
  if (!value || typeof value !== 'object' || typeof value.maximized !== 'boolean') return null;
  const numbers = ['x', 'y', 'width', 'height'].map(key => value[key]);
  if (!numbers.every(Number.isFinite) || value.width <= 0 || value.height <= 0) return null;
  return { x: value.x, y: value.y, width: value.width, height: value.height, maximized: value.maximized };
}

class MainWindowBounds {
  constructor({ file, screen }) {
    this.file = file;
    this.screen = screen;
  }

  open() {
    const saved = this.read();
    const display = saved && this.screen.getAllDisplays()
      .map(item => ({ area: item.workArea, shared: overlap(saved, item.workArea) }))
      .sort((a, b) => b.shared - a.shared)[0];
    if (!display?.shared) return this.first();
    const area = display.area, minWidth = Math.min(MIN_WIDTH, area.width), minHeight = Math.min(MIN_HEIGHT, area.height);
    const width = clamp(saved.width, minWidth, area.width), height = clamp(saved.height, minHeight, area.height);
    return {
      area, minWidth, minHeight, width, height, maximized: saved.maximized,
      x: clamp(saved.x, area.x, area.x + area.width - width),
      y: clamp(saved.y, area.y, area.y + area.height - height),
    };
  }

  first() {
    const area = this.screen.getPrimaryDisplay().workArea;
    const width = Math.min(FIRST_WIDTH, area.width), height = Math.min(FIRST_HEIGHT, area.height);
    return {
      area, width, height, maximized: false,
      minWidth: Math.min(MIN_WIDTH, area.width), minHeight: Math.min(MIN_HEIGHT, area.height),
      x: area.x + Math.round((area.width - width) / 2), y: area.y + Math.round((area.height - height) / 2),
    };
  }

  track(window, placement) {
    let normal = this.fit(window, placement.area);
    if (placement.maximized) window.maximize();
    const remember = () => {
      if (!window.isMaximized() && !window.isFullScreen() && !window.isMinimized()) normal = this.measure(window);
    };
    window.on('resized', remember);
    window.on('moved', remember);
    window.on('close', () => {
      remember();
      this.write({ ...normal, maximized: window.isMaximized() && !window.isFullScreen() });
    });
  }

  fit(window, area) {
    const frame = window.getBounds(), content = window.getContentBounds();
    const extraWidth = frame.width - content.width, extraHeight = frame.height - content.height;
    const width = Math.min(content.width, area.width - extraWidth), height = Math.min(content.height, area.height - extraHeight);
    const x = clamp(frame.x, area.x, area.x + area.width - width - extraWidth);
    const y = clamp(frame.y, area.y, area.y + area.height - height - extraHeight);
    if (width !== content.width || height !== content.height) window.setContentSize(width, height);
    if (x !== frame.x || y !== frame.y) window.setPosition(x, y);
    return { x, y, width, height };
  }

  measure(window) {
    const [x, y] = window.getPosition(), [width, height] = window.getContentSize();
    return { x, y, width, height };
  }

  read() {
    try {
      return validSaved(JSON.parse(fs.readFileSync(this.file, 'utf8')));
    } catch {
      return null;
    }
  }

  write(value) {
    const temporary = `${this.file}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
      fs.renameSync(temporary, this.file);
    } catch (error) {
      console.warn(`[main-window] bounds not saved: code=${typeof error?.code === 'string' ? error.code : 'UNKNOWN'}`);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }
}

module.exports = MainWindowBounds;
