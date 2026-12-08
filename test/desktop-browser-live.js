const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow, WebContentsView } = require('electron');
const BrowserController = require('../desktop/main/BrowserController');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-browser-live-'));
app.setPath('userData', userData);
app.once('quit', () => fs.rmSync(userData, { recursive: true, force: true }));

const server = http.createServer((_request, response) => {
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  response.end(`<!doctype html>
    <title>Browser live test</title>
    <h1 id="secret">secret-mooncake-417</h1>
    <button onclick="document.querySelector('#secret').textContent='clicked-firefly-932'">Reveal</button>`);
});

async function main() {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  await app.whenReady();
  const window = new BrowserWindow({ show: false, width: 800, height: 600 });
  const controller = new BrowserController({
    createView: (options) => new WebContentsView(options),
    onState() {},
  });
  controller.attachWindow(window);
  controller.setBounds({ x: 0, y: 0, width: 800, height: 600 });

  try {
    await controller.navigate(`http://127.0.0.1:${server.address().port}/`);
    const before = await controller.snapshot();
    const backgroundHidden = !controller.getState().visible && !window.isVisible();
    const match = before.text.match(/button "Reveal" \[ref=(e\d+)\]/);
    if (!match) throw new Error(`Button ref missing from snapshot:\n${before.text}`);
    controller.show();
    window.show();
    await controller.click(match[1]);
    const after = await controller.snapshot();
    const screenshot = await controller.screenshot();
    const screenshotBytes = Buffer.from(screenshot.data, 'base64');
    const result = {
      url: after.url,
      readSecret: before.text.includes('secret-mooncake-417'),
      backgroundHidden,
      clicked: after.text.includes('clicked-firefly-932'),
      screenshotBytes: screenshotBytes.length,
      screenshotPng: screenshotBytes.subarray(0, 8)
        .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
      windowVisible: window.isVisible(),
    };
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (!result.readSecret || !result.backgroundHidden || !result.clicked || !result.screenshotPng
        || result.screenshotBytes < 100 || !result.windowVisible) {
      throw new Error('Browser live acceptance failed');
    }
  } finally {
    controller.destroy();
    window.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
}

main().then(
  () => app.quit(),
  (error) => {
    process.stderr.write(`${error.stack || error.message}\n`);
    app.exit(1);
  },
);
