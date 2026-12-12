const assert = require('node:assert/strict');

const SAMPLE_KEY = 'sample-voice-key-not-real';
const sectionOf = kind => `document.querySelector("#settings-voice-${kind}-title").closest("section")`;
const TTS_FIRST = new Set(['minimax-cn', 'minimax-intl', 'landing-tts']);

exports.width = name => name === 'voice-narrow' ? 882 : null;

exports.run = async function voiceScene(name, { win, js, click, waitFor, delay, report }) {
  const part = name.slice('voice-'.length);
  const has = (kind, text) => `${sectionOf(kind)}.innerText.includes(${JSON.stringify(text)})`;
  const buttonIn = (kind, text) => `[...${sectionOf(kind)}.querySelectorAll('button')].find(n=>n.textContent.trim()===${JSON.stringify(text)})`;
  const press = async (kind, text) => { await js(`(()=>{const b=${buttonIn(kind, text)};if(!b)throw Error('button missing: '+${JSON.stringify(text)});b.click()})()`); await delay(60); };
  const fill = async (kind, value) => {
    await js(`(()=>{const n=${sectionOf(kind)}.querySelector('input[type=password]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(n,${JSON.stringify(value)});n.dispatchEvent(new Event('input',{bubbles:true}))})()`);
    await delay(30);
  };
  const reveal = kind => js(`${sectionOf(kind)}.scrollIntoView({block:"start"})`);
  const centre = (kind, text) => js(`(()=>{const r=${buttonIn(kind, text)}.getBoundingClientRect();return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)}})()`);
  const devtools = async () => { if (!win.webContents.debugger.isAttached()) win.webContents.debugger.attach('1.3'); return (method, params) => win.webContents.debugger.sendCommand(method, params); };
  const mouse = async (type, point) => (await devtools())('Input.dispatchMouseEvent', { type, ...point, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1 });
  const ready = kind => waitFor(`!!document.querySelector("#settings-voice-${kind}-title") && ${has('stt', '服务')}`);

  if (part.startsWith('landing-')) {
    const kind = part.slice('landing-'.length);
    await waitFor('typeof settingsFixture.openVoice === "function"');
    assert.equal(await js('!!document.querySelector("#settings-voice-stt-title")'), false);
    await js(`settingsFixture.openVoice({ deviceId: 'local', section: ${JSON.stringify(kind)} })`);
    await ready(kind);
    await waitFor('!document.querySelector(".global-settings-page .ui-state-loading")');
    report.landing = await js(`new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))).then(()=>{const page=document.querySelector(".global-settings-page"),gap=document.querySelector("#settings-voice-${kind}-title").parentElement.getBoundingClientRect().top-page.getBoundingClientRect().top;return {scrolled:page.scrollTop>0,onTop:Math.abs(gap)<=1||page.scrollTop>=page.scrollHeight-page.clientHeight-1}})`);
    assert.deepEqual(report.landing, { scrolled: true, onTop: true });
    report.checks.push('call intent lands the real App on global settings at ' + kind);
    return;
  }

  await click('[aria-label="全局设置"]');
  if (part === 'reading') { await waitFor(has('stt', '正在读取语音设置…')); await reveal('stt'); report.checks.push('voice reading'); return; }
  if (part === 'unread') { await waitFor(has('stt', '语音设置没读到。')); await reveal('stt'); report.checks.push('voice unread offers retry'); return; }
  await ready('stt');
  await reveal(TTS_FIRST.has(part) ? 'tts' : 'stt');

  if (['typed', 'saving', 'pressed'].includes(part) || part.startsWith('keyfail-')) {
    await press('stt', 'ElevenLabs'); await waitFor(has('stt', 'ElevenLabs key'));
    await fill('stt', SAMPLE_KEY);
  }
  if (part === 'saving') { await press('stt', '保存'); await waitFor(has('stt', '正在验证 key…')); }
  if (part.startsWith('keyfail-')) { await press('stt', '保存'); await waitFor(`!!${sectionOf('stt')}.querySelector('[role=alert]')`); }
  if (part === 'minimax-intl') { await press('tts', '国际版'); await waitFor(`!!${sectionOf('tts')}.querySelector('input[type=password]')`); }
  if (part === 'pick' || part === 'pickfail') {
    await js(`(()=>{const n=${sectionOf('stt')}.querySelector('select');Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(n,'scribe_v2');n.dispatchEvent(new Event('change',{bubbles:true}))})()`);
    await waitFor(part === 'pick' ? `${sectionOf('stt')}.querySelector('select').value==='scribe_v2' && !${sectionOf('stt')}.querySelector('select').disabled`
      : `!!${sectionOf('stt')}.querySelector('[role=alert]')`);
    if (part === 'pickfail') assert.equal(await js(`${sectionOf('stt')}.querySelector('select').value`), 'scribe_v3');
  }
  if (part === 'replace') { await press('stt', '更换'); await waitFor(`!!${sectionOf('stt')}.querySelector('input[type=password]')`); }
  if (part === 'delete' || part === 'deleted') { await press('stt', '删除'); await waitFor('!!document.querySelector("dialog[open]")'); }
  if (part === 'deleted') {
    await js(`[...document.querySelector("dialog[open]").querySelectorAll('button')].find(n=>n.textContent.trim()==='删除 key').click()`);
    await waitFor(`!document.querySelector("dialog[open]") && ${buttonIn('stt', '本机')}.getAttribute('aria-pressed')==='true'`);
    await reveal('stt');
  }
  if (part === 'disabled') { await press('stt', 'MiniMax'); await waitFor(`${buttonIn('stt', '保存')}?.disabled === true`); }
  if (part === 'hover') await mouse('mouseMoved', await centre('stt', 'MiniMax'));
  if (part === 'pressed') { const point = await centre('stt', '保存'); await mouse('mouseMoved', point); await mouse('mousePressed', point); }
  if (part === 'focus') {
    await (await devtools())('Emulation.setFocusEmulationEnabled', { enabled: true });
    await js(`${buttonIn('stt', '更换')}.focus()`);
    assert.equal(await js(`${buttonIn('stt', '更换')}.matches(':focus-visible')`), true);
  }
  if (part === 'narrow') {
    await press('tts', 'MiniMax'); await press('tts', '国际版'); await fill('tts', SAMPLE_KEY);
    report.voiceWidth = await js('Math.round(document.querySelector(".global-settings-page").getBoundingClientRect().width)');
    report.voiceOverflow = await js('(()=>{const p=document.querySelector(".global-settings-page");return p.scrollWidth>p.clientWidth})()');
    assert.equal(report.voiceOverflow, false);
  }
  await delay(100);
  report.checks.push('voice ' + part);
};
