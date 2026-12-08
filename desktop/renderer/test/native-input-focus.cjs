const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
module.exports = nativeImage => async function measureNativeFocus(win, selector, output, name, screenshots) {
  const js = code => win.webContents.executeJavaScript(code, true), delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const key = async (key, code, windowsVirtualKeyCode, modifiers = 0) => {
    for (const type of ['keyDown', 'keyUp']) await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode, modifiers });
  };
  const settled = () => js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  const target = `document.querySelector(${JSON.stringify(selector)})`;
  const measure = () => js(`(()=>{const n=${target},s=getComputedStyle(n),r=n.getBoundingClientRect();return{active:document.activeElement===n,visible:n.matches(':focus-visible'),checked:n.checked,value:n.value,type:n.type,appearance:s.appearance,outline:s.outlineStyle,outlineWidth:s.outlineWidth,offset:s.outlineOffset,shadow:s.boxShadow,border:s.border,rect:{x:r.x,y:r.y,width:r.width,height:r.height}}})()`);
  await js(`${target}.scrollIntoView({block:'nearest'})`); await delay(100);
  const original = await measure(), states = [];
  for (let index = 0; index < 2; index++) {
    await js(`${target}.blur()`); await delay(100);
    const before = await measure(), r = before.rect;
    const clip = { x: Math.floor(r.x) - 4, y: Math.floor(r.y) - 4, width: Math.ceil(r.x + r.width) - Math.floor(r.x) + 8, height: Math.ceil(r.y + r.height) - Math.floor(r.y) + 8 };
    await settled();
    const unfocused = await win.webContents.capturePage(clip);
    const visibility = await js(`(()=>{const s=${target}.style,v=[s.getPropertyValue('visibility'),s.getPropertyPriority('visibility')];s.setProperty('visibility','hidden','important');return v})()`);
    let hidden;
    try {
      await settled();
      assert.equal(await js(`getComputedStyle(${target}).visibility`), 'hidden');
      hidden = await win.webContents.capturePage(clip);
    } finally {
      await js(`${target}.style.setProperty('visibility',${JSON.stringify(visibility[0])},${JSON.stringify(visibility[1])})`);
      await settled();
    }
    await js(`${target}.focus()`);
    await key('Tab', 'Tab', 9, 8); await key('Tab', 'Tab', 9);
    await delay(100); await settled();
    const focused = await measure(), image = await win.webContents.capturePage(clip);
    const a = unfocused.toBitmap(), b = image.toBitmap(), blank = hidden.toBitmap();
    const bitmap = unfocused.getSize(), pixelScaleX = bitmap.width / clip.width, pixelScaleY = bitmap.height / clip.height;
    assert.ok(bitmap.width > 0 && bitmap.height > 0);
    assert.deepEqual(image.getSize(), bitmap); assert.deepEqual(hidden.getSize(), bitmap);
    assert.equal(a.length, bitmap.width * bitmap.height * 4);
    assert.equal(b.length, a.length); assert.equal(blank.length, a.length);
    const pixelScale = Math.sqrt(pixelScaleX * pixelScaleY);
    const box = { left: Math.floor((r.x - clip.x) * pixelScaleX), top: Math.floor((r.y - clip.y) * pixelScaleY), right: Math.ceil((r.x + r.width - clip.x) * pixelScaleX), bottom: Math.ceil((r.y + r.height - clip.y) * pixelScaleY) };
    const territory = new Uint8Array(bitmap.width * bitmap.height), expanded = new Uint8Array(territory.length);
    let elementPixels = 0, territoryPixels = 0;
    for (let pixel = 0; pixel < territory.length; pixel++) {
      const x = pixel % bitmap.width, y = Math.floor(pixel / bitmap.width), i = pixel * 4;
      const inside = x >= box.left && x < box.right && y >= box.top && y < box.bottom;
      if (inside) elementPixels++;
      if (inside || [0, 1, 2, 3].some(channel => a[i + channel] !== blank[i + channel])) { territory[pixel] = 1; territoryPixels++; }
    }
    for (let pixel = 0; pixel < territory.length; pixel++) if (territory[pixel]) {
      const x = pixel % bitmap.width, y = Math.floor(pixel / bitmap.width);
      for (let row = Math.max(0, y - 1); row <= Math.min(bitmap.height - 1, y + 1); row++) for (let column = Math.max(0, x - 1); column <= Math.min(bitmap.width - 1, x + 1); column++) expanded[row * bitmap.width + column] = 1;
    }
    let changedBytes = 0, outsideBytes = 0, visiblePixels = 0;
    for (let i = 0; i < a.length; i += 4) if (Math.max(...[0, 1, 2].map(channel => Math.abs(a[i + channel] - b[i + channel]))) >= 24) visiblePixels++;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) { changedBytes++; if (!expanded[Math.floor(i / 4)]) outsideBytes++; }
    const coverage = { elementPixels, territoryPixels, extraPixels: territoryPixels - elementPixels, expandedPixels: expanded.reduce((sum, value) => sum + value, 0) };
    if (screenshots) {
      fs.writeFileSync(path.join(output, `${name}-${index}-unfocused.png`), unfocused.toPNG());
      fs.writeFileSync(path.join(output, `${name}-${index}-focused.png`), image.toPNG());
      fs.writeFileSync(path.join(output, `${name}-${index}-hidden.png`), hidden.toPNG());
      const mask = Buffer.alloc(a.length, 255);
      for (let pixel = 0; pixel < territory.length; pixel++) if (expanded[pixel]) {
        const i = pixel * 4; mask[i] = territory[pixel] ? 80 : 200; mask[i + 1] = territory[pixel] ? 160 : 200; mask[i + 2] = territory[pixel] ? 40 : 200;
      }
      fs.writeFileSync(path.join(output, `${name}-${index}-territory.png`), nativeImage.createFromBitmap(mask, { width: bitmap.width, height: bitmap.height }).toPNG());
    }
    states.push({ before, focused, changedBytes, outsideBytes, visiblePixels, controlPixels: (clip.width - 8) * pixelScaleX * (clip.height - 8) * pixelScaleY, pixelScale, bitmap, bitmapBytes: a.length, focusedBytes: b.length, coverage });
    console.log('NATIVE_FOCUS_COVERAGE ' + JSON.stringify({ name, index, ...coverage, outsideBytes }));
    if (!index) { await (original.type === 'range' ? key('ArrowRight', 'ArrowRight', 39) : key(' ', 'Space', 32)); await delay(60); }
  }
  if (original.type === 'checkbox' && (await measure()).checked !== original.checked) { await key(' ', 'Space', 32); await delay(60); }
  if (original.type === 'range') { await key('ArrowLeft', 'ArrowLeft', 37); await delay(60); }
  await js(`${target}.blur()`);
  return { selector, original, states, restored: await measure() };
};
