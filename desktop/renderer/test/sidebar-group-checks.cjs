const assert = require('node:assert/strict');

module.exports = async function inspectSidebarGroups(js, report, context) {
  if (!/sidebar-inspector$|sidebar-status-(hover|focus)$|window-list-(closed|open)$/.test(context)) return;
  const measured = await js(`(()=>{
    const box=n=>n.getBoundingClientRect().toJSON();
    const visible=n=>!!n&&getComputedStyle(n).visibility==='visible'&&!!n.getClientRects().length;
    const inside=(a,b)=>a.left>=b.left-.5&&a.right<=b.right+.5&&a.top>=b.top-.5&&a.bottom<=b.bottom+.5;
    const list=document.querySelector('.mobile-windows');
    if(list){
      const probe=document.createElement('span');probe.style.fontSize='var(--font-aux)';list.append(probe);const aux=parseFloat(getComputedStyle(probe).fontSize);probe.remove();
      const fonts=['.mobile-nav button','.mobile-windows h2','.mobile-windows h3'].map(selector=>({selector,nodes:[...document.querySelectorAll(selector)].map(n=>{const range=document.createRange();range.selectNodeContents(n);return{size:parseFloat(getComputedStyle(n).fontSize),fits:inside(range.getBoundingClientRect(),box(n)),rect:box(n)}})}));
      const toggle=list.querySelector('.collected-side-toggle');
      return{platform:'mobile',viewport:{width:innerWidth,height:innerHeight},aux,fonts,expanded:toggle?.getAttribute('aria-expanded')??null,collected:!!list.querySelector('[data-window=sleep]'),nested:!!list.querySelector('.collected-side-list [data-window=sleep]'),names:[...list.querySelectorAll('.mobile-window strong')].map(n=>getComputedStyle(n).fontSize),overflow:document.documentElement.scrollWidth>innerWidth};
    }
    const sidebar=document.querySelector('[data-sidebar-device=local]');
    const cards=[...sidebar.querySelectorAll('.workspace .group-card')].map(n=>({background:getComputedStyle(n).backgroundColor,radius:parseFloat(getComputedStyle(n).borderTopLeftRadius),rows:n.querySelectorAll('.window-row').length}));
    const open=document.querySelector('.ui-tooltip:popover-open');
    const rows=[...sidebar.querySelectorAll('.window-row')].map(n=>{const state=n.querySelector('.window-status'),select=n.querySelector('.window-select'),tipText=state.getAttribute('aria-description'),tip=open&&state.matches(':hover')&&open.textContent===tipText?open:null,line=getComputedStyle(n,'::before');return{id:n.dataset.window,model:!!n.querySelector('.window-model'),text:n.textContent,last:n.lastElementChild===state,status:box(state),name:box(select),row:box(n),tipVisible:!!tip&&visible(tip),tipText,tipFits:!!tip&&inside(box(tip),{left:0,top:0,right:innerWidth,bottom:innerHeight}),description:select.getAttribute('aria-description'),divider:line.content!=='none'&&parseFloat(line.height)===1,shadow:getComputedStyle(n).boxShadow}});
    return{platform:'desktop',cards,rows};
  })()`);
  (report.groups ||= []).push({ context, ...measured });
  if (report.label !== 'after') return;
  if (measured.platform === 'mobile') {
    assert.deepEqual(measured.viewport, { width: 390, height: 844 });
    for (const [index, group] of measured.fonts.entries()) {
      assert.ok(group.nodes.length, `${context}: ${group.selector} exists`);
      for (const node of group.nodes) {
        assert.ok(node.size < [21, 21, 20][index] && node.size >= measured.aux, `${context}: reduced navigation/group font stays above auxiliary role`);
        assert.ok(node.fits, `${context}: navigation/group text fits`);
      }
      for (let i = 1; i < group.nodes.length; i++) {
        const a = group.nodes[i - 1].rect, b = group.nodes[i].rect;
        assert.ok(a.right <= b.left + .5 || a.bottom <= b.top + .5, `${context}: navigation/group labels do not overlap`);
      }
    }
    assert.ok(measured.names.length && measured.names.every(size => size === '16px'), 'contact identity size unchanged');
    assert.equal(measured.overflow, false);
    const open = context.endsWith('-open');
    assert.equal(measured.expanded, String(open), `${context}: collected toggle state`);
    assert.equal(measured.collected, open, `${context}: collected row only mounts after expansion`);
    assert.equal(measured.nested, open, `${context}: collected row belongs to fold`);
    return;
  }
  assert.equal(measured.cards.length, 1, 'one card for the nonempty workspace');
  assert.ok(measured.cards.every(card => card.background === 'rgb(255, 255, 255)' && card.radius > 0 && card.rows === 3), 'white rounded group contains all rows');
  assert.equal(measured.rows.length, 3);
  for (const row of measured.rows) {
    assert.equal(row.model, false, 'no sidebar model node');
    assert.doesNotMatch(row.text, /拿着|收了/);
    assert.equal(row.last, true, 'status is the last child');
    assert.ok(row.name.right <= row.status.left + .5 && row.row.right - row.status.right <= 12, 'status is rightmost without overlapping identity');
    assert.equal(row.description, row.tipText, 'keyboard name control describes its status');
    assert.equal(row.shadow, 'none', 'rows are not separate cards');
    if (row.id !== 'sample') assert.equal(row.divider, true, 'internal row divider');
    const shown = row.id === 'sample' && /sidebar-status-hover$/.test(context);
    assert.equal(row.tipVisible, shown, `${context}: status tip shows on status-dot hover only`);
    if (shown) assert.ok(row.tipFits, 'tooltip is inside viewport');
  }
};
