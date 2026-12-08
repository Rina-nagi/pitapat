const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const { displayName } = require('../desktop/main/AppIdentity');

function read(relative) {
  return fs.readFileSync(path.join(ROOT, relative), 'utf8');
}

// 每一格单独报：那一格找不到（标签删了、结构改了）也要红，并且说是哪一格，⛔ 找不到就当对上。
function slot(where, file, pattern) {
  const match = read(file).match(pattern);
  assert.ok(match, `找不到「${where}」那一格（${file}）；结构改了就把这条测试一起改`);
  return { where, value: match[1].trim() };
}

test('界面上叫这个 App 的那几格都跟着 AppIdentity.displayName', () => {
  const slots = [
    slot('桌面页标题', 'desktop/renderer/index.html', /<title>([^<]*)<\/title>/),
    slot('手机页标题', 'desktop/renderer/mobile/index.html', /<title>([^<]*)<\/title>/),
    slot('窗口栏左上角', 'desktop/renderer/src/main.jsx', /<span className="window-title">([^<]*)<\/span>/),
    slot('终端看板欢迎语', 'desktop/renderer/src/TerminalBoard.jsx', /<strong>Welcome to ([^<]*)!<\/strong>/),
    slot('终端看板版本行', 'desktop/renderer/src/TerminalBoard.jsx', /<dd>([^<{]*) \{version\}<\/dd>/),
  ];
  const manifest = JSON.parse(read('desktop/renderer/mobile/manifest.webmanifest'));
  slots.push({ where: '手机加到主屏幕的名字（manifest name）', value: manifest.name });
  slots.push({ where: '手机主屏幕图标下的短名（manifest short_name）', value: manifest.short_name });

  for (const { where, value } of slots) {
    assert.equal(value, displayName, `「${where}」写的是「${value}」，要跟着 AppIdentity.displayName「${displayName}」`);
  }
});