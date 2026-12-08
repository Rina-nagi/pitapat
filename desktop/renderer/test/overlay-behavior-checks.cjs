const assert = require('node:assert/strict');

module.exports = async function ({ win, js, delay, wait, click, point, key, fill, mount, submit, scope, label, report }) {
  const after = label === 'after', kinds = ['rename', 'archive', 'project-create', 'project-edit', 'project-archive', 'meeting-edit', 'meeting-reject', 'ask-reply'];
  const exists = () => js(`!!document.querySelector(${JSON.stringify(scope)})`);
  const check = async (id, provenance, predicate) => {
    assert.ok(await predicate(), id);
    report.behaviors.push({ id, provenance, passed: true });
  };
  const remember = () => js(`window.lastOverlay=document.querySelector(${JSON.stringify(scope)});void 0`);
  const focusOpener = () => js('document.querySelector("[data-window=sample] .window-select").focus();window.overlayOpener=document.activeElement;void 0');
  await js(`window.modalMenuCounts=[];const originalShowModal=HTMLDialogElement.prototype.showModal;HTMLDialogElement.prototype.showModal=function(){window.modalMenuCounts.push(document.querySelectorAll('[role=menu]:popover-open').length);return originalShowModal.call(this)};void 0`);

  for (const kind of kinds) {
    await focusOpener(); await mount(kind);
    if (after || ['rename', 'archive'].includes(kind)) {
      await check(`${kind}: initial focus`, after && !['rename', 'archive'].includes(kind) ? '新' : '照旧', () => js(`(()=>{const n=document.querySelector(${JSON.stringify(scope)});const target=${['archive', 'project-archive'].includes(kind) ? "[...n.querySelectorAll('button')].find(b=>b.textContent==='取消')" : "n.querySelector('input:not([type=checkbox]):not(:disabled),textarea:not(:disabled),select:not(:disabled)')"};return document.activeElement===target})()`));
    }
    if (after || kind !== 'ask-reply') {
      await key('Escape');
      await check(`${kind}: idle Escape closes`, kind === 'ask-reply' ? '新' : '照旧', async () => !await exists());
      if (after || ['rename', 'archive'].includes(kind)) await check(`${kind}: Escape returns focus`, ['rename', 'archive'].includes(kind) ? '照旧' : '新', () => js('document.activeElement===window.overlayOpener'));
    }
    await mount(kind); await point(24, 24);
    const backdrop = kind.startsWith('meeting-') || kind === 'ask-reply';
    await check(`${kind}: idle backdrop ${backdrop ? 'closes' : 'stays'}`, kind.startsWith('meeting-') ? '照旧（C-001）' : '照旧', async () => await exists() !== backdrop);
    if (kind === 'rename') {
      await mount(kind); await click(`${scope} .close-button`);
      await check('rename: idle close button closes', '照旧', async () => !await exists());
    }

    await focusOpener(); await mount(kind); await remember();
    const size = win.getContentSize(); win.setContentSize(size[0] - 40, size[1]); await delay(60);
    await js('document.dispatchEvent(new Event("scroll"))');
    await check(`${kind}: idle resize and scroll stay open`, '照旧', exists);
    win.setContentSize(...size); await delay(60);
    await js('window.removeOverlay()'); await delay(50);
    await check(`${kind}: idle parent removes overlay`, '照旧', async () => !await exists());
    if (after || ['rename', 'archive', 'meeting-edit', 'meeting-reject'].includes(kind)) await check(`${kind}: parent closes native dialog`, ['rename', 'archive', 'meeting-edit', 'meeting-reject'].includes(kind) ? '照旧' : '新', () => js('lastOverlay.open===false'));
    if (after || ['rename', 'archive'].includes(kind)) await check(`${kind}: idle parent returns focus`, ['rename', 'archive'].includes(kind) ? '照旧' : '新', () => js('document.activeElement===window.overlayOpener'));

    await mount(kind); await submit(kind);
    await key('Escape');
    await check(`${kind}: pending Escape stays`, '照旧', exists);
    if (kind === 'rename') {
      await check('rename: pending close button is disabled and grey', '照旧', () => js(`(()=>{const n=document.querySelector(${JSON.stringify(`${scope} .close-button`)});return n.disabled&&Number(getComputedStyle(n).opacity)<1})()`));
      await click(`${scope} .close-button`); await check('rename: pending close button stays', '照旧', exists);
    }
    await point(24, 24); await check(`${kind}: pending backdrop stays`, '照旧', exists);
    win.setContentSize(size[0] - 40, size[1]); await delay(60); await js('document.dispatchEvent(new Event("scroll"))');
    await check(`${kind}: pending resize and scroll stay open`, '照旧', exists);
    win.setContentSize(...size); await delay(60); await remember();
    await js('window.removeOverlay()'); await delay(50);
    await check(`${kind}: pending parent removes overlay`, '照旧', async () => !await exists());
    if (after || ['rename', 'archive', 'meeting-edit', 'meeting-reject'].includes(kind)) await check(`${kind}: pending unmounted native dialog is closed`, ['rename', 'archive', 'meeting-edit', 'meeting-reject'].includes(kind) ? '照旧' : '新', () => js('lastOverlay.open===false'));
    await js('window.resolveOverlay()'); await delay(50);
    await check(`${kind}: pending result keeps original callback ownership`, kind === 'rename' ? '父层仍收到保存，已卸载弹窗不再关一次' : '照旧', () => js(`overlayState.writes.length===1&&overlayState.receipts===1&&overlayState.closed===${['archive', 'ask-reply'].includes(kind) ? 1 : 0}`));
  }

  await focusOpener();
  await js('window.overlayReturnTarget=document.querySelector(".inspector-toggle");void 0');
  await mount('rename', '({returnTarget:window.overlayReturnTarget})'); await js('window.removeOverlay()'); await delay(50);
  await check('rename: parent unmount honors explicit returnFocusRef', '照旧', () => js('document.activeElement===window.overlayReturnTarget'));

  for (const kind of ['window-menu', 'group-menu']) {
    const trigger = kind === 'window-menu' ? '#overlay-fixture .window-select' : '#overlay-fixture .group-member-label';
    const menu = '#overlay-fixture [role=menu]:popover-open';
    const opened = () => js(`!!document.querySelector(${JSON.stringify(menu)})`);
    const open = async mode => {
      await mount(kind);
      if (mode === 'right') await click(trigger, 'right');
      else { await js(`document.querySelector(${JSON.stringify(trigger)}).focus()`); await key(mode === 'shift-f10' ? 'F10' : 'ContextMenu', mode === 'shift-f10' ? 8 : 0); }
      await wait(menu);
    };
    for (const mode of ['right', 'context-key', 'shift-f10']) {
      await open(mode); await check(`${kind}: opens via ${mode}`, '照旧', opened);
      for (const [command, expected] of [['ArrowDown', '归档'], ['Home', '重命名'], ['End', '归档'], ['ArrowUp', '重命名']]) {
        await key(command); await check(`${kind}: ${mode} ${command}`, '照旧', () => js(`document.activeElement.textContent===${JSON.stringify(expected)}`));
      }
      await key('Escape');
      await check(`${kind}: ${mode} Escape closes and returns focus`, '照旧', () => js(`!document.querySelector(${JSON.stringify(menu)})&&document.activeElement===document.querySelector(${JSON.stringify(trigger)})`));
    }
    await open('right'); await point(4, 600);
    await check(`${kind}: outside pointer closes`, '照旧', async () => !await opened());
    await open('right'); await js('document.querySelector("[data-window=sample] .window-select").focus()'); await delay(50);
    await check(`${kind}: outside focus closes`, '照旧', async () => !await opened());
    await open('right'); await js('document.dispatchEvent(new Event("scroll"))'); await delay(50);
    await check(`${kind}: outside scroll closes`, '照旧', async () => !await opened());

    await mount(kind);
    await js(`document.querySelector(${JSON.stringify(trigger)}).dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:innerWidth-1,clientY:innerHeight-1}))`); await wait(menu);
    const edge = () => js(`(()=>{const r=document.querySelector(${JSON.stringify(menu)}).getBoundingClientRect();return{left:r.left,top:r.top,right:r.right,bottom:r.bottom,width:innerWidth,height:innerHeight}})()`);
    const inside = r => r.left >= 7.5 && r.top >= 7.5 && r.right <= r.width - 7.5 && r.bottom <= r.height - 7.5;
    const first = await edge(); assert.ok(inside(first), `${kind}: bottom-right 8px inset`);
    report.behaviors.push({ id: `${kind}: bottom-right 8px inset`, provenance: '照旧', passed: true, bounds: first });
    const size = win.getContentSize(); win.setContentSize(size[0] - 80, size[1] - 80); await delay(80);
    const resized = await edge(); assert.ok(inside(resized), `${kind}: resize reclamps to 8px`);
    report.behaviors.push({ id: `${kind}: resize reclamps to 8px`, provenance: '照旧', passed: true, bounds: resized });
    win.setContentSize(...size); await delay(50);
    await js(`window.oldMenu=document.querySelector(${JSON.stringify(menu)});window.removeOverlay()`); await delay(50);
    await check(`${kind}: parent removes open menu`, '照旧', () => js('!oldMenu.isConnected&&!oldMenu.matches(":popover-open")'));

    await mount(kind, '({busy:true})'); await click(trigger, 'right'); await wait(menu);
    await check(`${kind}: busy archive stays disabled with original reason`, '照旧', () => js(`(()=>{const n=[...document.querySelectorAll(${JSON.stringify(`${menu} button`)})].find(n=>n.textContent==='归档');return n.disabled&&n.getAttribute('aria-description')==='等这只鼠忙完再归档'})()`));
    await key('ArrowDown'); await check(`${kind}: navigation skips disabled archive`, '照旧', () => js('document.activeElement.textContent==="重命名"'));

    await open('right'); await js('window.modalMenuCounts=[]'); await key('Enter'); await wait('#overlay-fixture dialog[open]');
    await check(`${kind}: action closes menu before modal opens on top`, '照旧', () => js(`(()=>{const n=document.querySelector('#overlay-fixture dialog[open]'),r=n.getBoundingClientRect();return !document.querySelector('[role=menu]:popover-open')&&modalMenuCounts.length===1&&modalMenuCounts[0]===0&&document.elementFromPoint(r.x+r.width/2,r.y+r.height/2).closest('dialog')===n&&overlayState.selections===0})()`));
    await key('Escape');
    await check(`${kind}: rename honors row returnFocusRef`, '照旧', () => js(`document.activeElement===document.querySelector(${JSON.stringify(kind === 'window-menu' ? '#overlay-fixture .window-row' : trigger)})`));
    await open('right'); await key('Enter'); await wait('#overlay-fixture dialog[open]');
    await js('window.detachedDialog=document.querySelector("#overlay-fixture dialog[open]");window.removeOverlay()'); await delay(50);
    await js('detachedDialog.close()');
    await check(`${kind}: removed trigger and repeated close fall back to document`, '照旧', () => js('!detachedDialog.isConnected&&document.activeElement===document.body'));
  }
  await js('window.clearOverlay()'); await delay(50);
};
