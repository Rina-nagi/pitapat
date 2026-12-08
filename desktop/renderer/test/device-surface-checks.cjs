const assert = require('node:assert/strict');
module.exports = function checkDeviceSurfaces(sample) {
  for(const f of sample.fonts) assert.ok(f.size>=f.expected-.01, `${sample.context} ${f.selector} actual font ${f.size}px < ${f.expected}px`);
  for(const c of sample.contrasts) assert.ok(c.ratio>=4.5, `${sample.context} ${c.role} contrast ${c.ratio}: ${c.text}`);
  for(const item of sample.layouts){
    for(const c of item.children) assert.ok(c.box.x>=item.box.x-1 && c.box.right<=item.box.right+1,`${sample.context} ${item.selector} child exceeds parent: ${c.text}`);
    for(let i=0;i<item.children.length;i++)for(let j=i+1;j<item.children.length;j++){
      const a=item.children[i].box,b=item.children[j].box;
      assert.ok(Math.min(a.right,b.right)-Math.max(a.x,b.x)<=1 || Math.min(a.bottom,b.bottom)-Math.max(a.y,b.y)<=1,`${sample.context} ${item.selector} children overlap`);
    }
  }
  for(const t of sample.texts)for(const r of t.rects)assert.ok(r.x>=t.parent.x-1 && r.right<=t.parent.right+1,`${sample.context} text exceeds own box: ${t.text}`);
  for(const c of sample.copyCommands)assert.equal(c.marker,undefined,'code plus copy remains native');
  if(sample.mobile && sample.cards.length){
    assert.equal(sample.pageTitle,'设备·状态');
    assert.doesNotMatch(sample.bodyText,/后台出事了，要回电脑上处理|这一轮多久了|合成样张工位/);
    assert.match(sample.bodyText,/在跑 · 已经起来/);
    for(const card of sample.cards){
       assert.equal(card.buttons.align,'flex-end');
      const last=card.buttons.children.at(-1);assert.ok(Math.abs(last.box.right-card.buttons.box.right)<1,'actions reach the right edge');
      assert.ok(card.buttons.box.bottom<=card.box.bottom && card.box.bottom-card.buttons.box.bottom<20,'actions stay at card bottom');
      for(const button of card.buttons.children){assert.ok(button.box.width>=44&&button.box.height>=44,button.label+' touch size');}
    }
    if(sample.kind==='device-collected')assert.deepEqual(sample.cards.map(card=>card.id),['primary','sample','partner']);
  }
  if(sample.terminal){
    const terminal=sample.terminal;assert.equal(terminal.overflow,false);assert.equal(terminal.focused,false,'sample has the keyboard closed');assert.match(terminal.process,/过程第1行/);
    if(sample.mobile){
      assert.equal(terminal.status,false);assert.equal(terminal.rows,1);assert.equal(terminal.resize,'none');
      assert.deepEqual(terminal.buttons,['停止']);assert.ok(terminal.stop.width>=44&&terminal.stop.height>=44);
      assert.ok(terminal.stop.x>=terminal.field.right,'stop is to the right');assert.ok(Math.abs((terminal.stop.y+terminal.stop.height/2)-(terminal.field.y+terminal.field.height/2))<2,'stop is on the input row');
    }else{assert.equal(terminal.status,true);assert.equal(terminal.rows,2);assert.deepEqual(terminal.buttons,[]);assert.match(terminal.placeholder,/! 跑 shell/);}
  }
  if(sample.identities.length && sample.kind!=='empty-agents'){
    const identity=sample.identities.find(n=>n.label===sample.names.full);
    assert.ok(identity,`${sample.context} full accessible side address`);
    assert.equal(identity.text,sample.names.mouse,`${sample.context} visible side mouse name`);
    assert.equal(identity.line,sample.names.thread,`${sample.context} visible side thread`);
    assert.equal(identity.hover,sample.names.full,`${sample.context} full hover address`);
    assert.ok(sample.ax.some(n=>n.name===sample.names.full&&['heading','rowheader'].includes(n.role)),`${sample.context} actual AX full side address`);
  }
};
