module.exports = async function measureDeviceSurfaces() {
  const waitHover = async visible => {
    for (let i = 0; i < 100; i++) {
      if (!!document.querySelector('.ui-tooltip:popover-open') === visible) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw Error(`tooltip did not ${visible ? 'appear' : 'disappear'}`);
  };
  const hoverText = async node => {
    node.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
    if (node.closest('[data-tooltip-anchor]')) await waitHover(true);
    const text = document.querySelector('.ui-tooltip:popover-open')?.textContent ?? null;
    node.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse' }));
    if (text !== null) await waitHover(false);
    return text;
  };
  const rect = node => { const r=node.getBoundingClientRect(); return { x:r.x,y:r.y,right:r.right,bottom:r.bottom,width:r.width,height:r.height }; };
  const visible = node => node.getBoundingClientRect().width>0 && node.getBoundingClientRect().height>0 && getComputedStyle(node).visibility==='visible';
  const mobile = !!document.querySelector('.mobile-shell');
  const root = mobile ? document.querySelector('.mnav-page:not(.mnav-under)') || document.querySelector('.mobile-shell') : document.querySelector('.desktop:not([hidden])');
  const roles = [
    ['.device-log-rows',mobile?'--font-code':'--font-aux'],['.device-keys-name small','--font-aux'],['.resident-service-name small','--font-aux'],['.resident-service-status small','--font-aux'],
    ['.phone-secondary','--font-aux'],['.telegram-form label','--font-control'],['.telegram-connected p','--font-aux'],['.mobile-agent-controls','--font-aux'],['.device-agent-thread','--font-aux'],
  ];
  const fonts=roles.flatMap(([selector,role])=>[...root.querySelectorAll(selector)].filter(visible).map(n=>{
    const probe=document.createElement('span');probe.style.fontSize=`var(${role})`;n.appendChild(probe);const expected=parseFloat(getComputedStyle(probe).fontSize);probe.remove();
    return{selector,text:n.textContent,role,expected,size:parseFloat(getComputedStyle(n).fontSize)};
  }));
  const groups=['.device-agents tbody tr','.device-keys-row','.resident-service-row','.device-log-row','.device-log-filters','.phone-table tr','.mobile-agent-card','.mobile-agent-buttons'];
  const layouts=groups.flatMap(selector=>[...root.querySelectorAll(selector)].filter(visible).map(n=>({selector,box:rect(n),children:[...n.children].filter(visible).map(c=>({text:c.textContent,box:rect(c)}))})));
  const texts=[...root.querySelectorAll('.device-agents th,.device-agents td,.device-keys-name,.device-keys-name small,.device-keys-model,.device-keys-credential,.device-keys-windows,.resident-service-name strong,.resident-service-name small,.resident-service-label,.resident-service-status span,.resident-service-status small,.device-log-row time,.device-log-who,.device-log-text,.device-log-filters>label,.phone-table th,.phone-table td,.mobile-agent-card h3,.device-agent-thread,.mobile-model-readonly span')].filter(visible).flatMap(n=>[...n.childNodes].filter(c=>c.nodeType===Node.TEXT_NODE&&c.textContent.trim()).map(c=>{const range=document.createRange();range.selectNodeContents(c);return{text:c.textContent,parent:rect(n),rects:[...range.getClientRects()].map(r=>({x:r.x,right:r.right,y:r.y,bottom:r.bottom}))};}));
  const identities=[];
  for(const n of root.querySelectorAll('.device-agents tbody th[scope=row],.mobile-agent-card h3'))identities.push({text:(n.querySelector('.device-agent-open')||n).childNodes[0]?.textContent,line:n.querySelector('small')?.textContent,label:n.getAttribute('aria-label'),hover:await hoverText(n)});
  const usage=root.querySelector('.device-usage');
  const cards=[...root.querySelectorAll('.mobile-agent-card')].map(card=>{const controls=card.querySelector('.mobile-agent-controls'),buttons=card.querySelector('.mobile-agent-buttons');return{id:card.dataset.agent,text:card.innerText,box:rect(card),divider:controls?getComputedStyle(controls).borderTopWidth:null,buttons:buttons?{box:rect(buttons),align:getComputedStyle(buttons).justifyContent,children:[...buttons.querySelectorAll('button')].map(button=>({box:rect(button),label:button.getAttribute('aria-label'),icon:button.querySelector('svg')?.getAttribute('width')}))}:null};});
  const field=root.querySelector('.board-composer textarea'),stop=[...root.querySelectorAll('.board-composer button')].find(button=>button.textContent==='停止');
  const terminal=field?{rows:field.rows,field:rect(field),resize:getComputedStyle(field).resize,placeholder:field.placeholder,status:!!root.querySelector('.board-status'),buttons:[...root.querySelectorAll('.board-composer button')].map(button=>button.textContent),stop:stop?rect(stop):null,focused:document.activeElement===field,process:root.querySelector('.board-output')?.innerText,overflow:root.querySelector('.terminal-board').scrollWidth>root.querySelector('.terminal-board').clientWidth}:null;
  return{mobile,cards,terminal,pageTitle:document.querySelector('.mobile-page-heading strong')?.textContent,viewport:{width:innerWidth,height:innerHeight},fonts,layouts,texts,identities,usage:usage?{text:usage.textContent,box:rect(usage)}:null,copyCommands:[...document.querySelectorAll('.device-copy-command')].filter(visible).map(n=>({text:n.textContent,marker:n.dataset.uiControl})),bodyText:root.innerText,keysColumns:root.querySelector('.device-keys-row')?getComputedStyle(root.querySelector('.device-keys-row')).gridTemplateColumns:null};
};
