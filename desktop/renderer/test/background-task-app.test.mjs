import test from 'node:test';
import assert from 'node:assert/strict';
import { testElectron } from './test-electron.mjs';
import { localSourceModule } from './device-fixture.mjs';
import { createRequire } from 'node:module';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { BROWSER_GAP } from '../src/sidePanelLayout.js';
import { viteFileUrl } from './vite-file-url.mjs';
const require = createRequire(import.meta.url), { build } = require('esbuild');

const openTaskRows = String.raw`
const showTaskRows=()=>act('[...document.querySelectorAll(".turn-process-group>details:not([open])>.turn-process-summary")].filter(n=>n.querySelector(".background-task-dot")||n.textContent.includes("Used 2 tools")).forEach(n=>n.click())');
`;
const appearanceDriver = String.raw`
const mobile=scene.startsWith('mobile:'),board=scene.startsWith('board:'),name=scene.split(':')[1];
await act(mobile?'document.querySelector(".mobile-window[data-window=one]").click()':'document.querySelector("[data-window=one] .window-select").click()');
if(!mobile){await act('document.querySelector(".inspector-toggle").click()');await check('order panel open and the left column folds to keep a 560 centre at 1100','document.querySelector(".inspector-toggle").getAttribute("aria-expanded")==="true"&&!!document.querySelector("[aria-label=展开侧栏]")');}
if(board)await act('document.querySelector("[aria-label=切换到终端]").click()');
await delay(400);
if(name.startsWith('launch')||['completed','failed','stopped','unknown'].includes(name)){
  if(!board){
    await check('unowned history keeps its original action visible without a disclosure or duplicate title','!!document.querySelector(".background-task-action")&&!document.querySelector(".background-task-action").closest("details")&&!document.body.textContent.includes("后台活动")&&!document.querySelector(".background-task-action .is-spinning")');
  }
  await check('existing per-view grouping retained','document.querySelectorAll(".background-task-action").length==='+ (mobile&&name==='launch-three'?3:1));
  const expected=name.startsWith('launch')?(name==='launch-one'||mobile?'1 background agent launched':'3 background agents launched'):({completed:'跑完了',failed:'出错了',stopped:'被停了',unknown:'结束了'})[name];
  await check('real label and status', '[...document.querySelectorAll(".background-task-action-heading")].every(n=>n.textContent.includes('+JSON.stringify(expected)+'))');
  const values=await js('(()=>{const n=document.querySelector(".background-task-action-heading"),s=getComputedStyle(n),dot=n.querySelector(".background-task-dot"),d=getComputedStyle(dot),copy=n.lastElementChild,body=document.querySelector(".board-assistant .board-line>span:last-child")||document.querySelector(".message-markdown"),r=copy.getBoundingClientRect(),bounds=n.getBoundingClientRect(),range=document.createRange(),probe=document.createElement("span");range.selectNodeContents(copy);probe.style.fontSize="var(--font-aux)";document.body.append(probe);const aux=parseFloat(getComputedStyle(probe).fontSize);probe.remove();return {font:s.fontSize,aux,button:n.classList.contains("ui-button"),body:getComputedStyle(body).fontSize,weight:s.fontWeight,width:parseFloat(d.width),height:parseFloat(d.height),color:d.backgroundColor,ink:s.color,noOverlap:r.left>=dot.getBoundingClientRect().right,noOverflow:[...range.getClientRects()].every(p=>p.left>=bounds.left-1&&p.right<=bounds.right+1)&&n.scrollWidth<=n.clientWidth+1}})()');
  console.log('APPEARANCE '+JSON.stringify({scene,...values}));
  if((values.button?!(parseFloat(values.font)>=values.aux):values.font!==values.body)||values.weight!=='400'||!(values.width<11.1094&&values.height<18)||values.color===values.ink||!values.noOverlap||!values.noOverflow)throw Error('action computed style or long-title layout: '+JSON.stringify(values));
  if(name.startsWith('launch'))await check('desktop retains task details; mobile shows the original launch heading only', 'document.querySelectorAll(".background-task-tree .background-task-row").length==='+ (mobile ? 0 : name==='launch-one' ? 1 : 3));
  else{await check('finish omits duration and duplicate tree','!document.querySelector(".background-task-tree")&&!document.querySelector(".background-task-action-heading").textContent.includes("1s")');if(!mobile)await check('finish is keyboard reachable','document.querySelector(".background-task-action-heading").tagName==="BUTTON"&&document.querySelector(".background-task-action-heading").tabIndex===0');}
}
if(name==='within-turn'){
  await check('both actions belong to the turn and only its two tools count', '(()=>{const group=document.querySelector(".turn-timeline .turn-process-group");return group.textContent.includes("Used 2 tools")&&!document.querySelector(".background-task-action")&&!group.querySelector("details").open&&!group.querySelector(".process-background-outcome")&&!group.textContent.includes("后台：")})()');
  await showTaskRows();
  await check('two task actions mount inside their original turn', 'document.querySelectorAll(".turn-timeline .turn-process-group .background-task-action").length===2&&document.querySelectorAll(".background-task-action").length===2');
  await check('original launch and finish remain in tool order', '[...document.querySelectorAll(".turn-timeline .turn-process-item")].map(n=>n.querySelector(".trace-title")?.textContent||n.querySelector(".background-task-action")?.dataset.taskId).join(",")==="Read,a,Write,b"');
  await check('expanded task row keeps its outcome', 'document.querySelector(".background-task-action[data-task-id=b]").textContent.includes("出错了")');
  for(const task of ['a','b']){
    await act('document.querySelector(".background-task-action[data-task-id='+task+'] button").click()');
    await check('opens original task detail '+task, 'document.querySelector(".background-task-detail h2").textContent===taskItems.find(item=>item.taskId==='+JSON.stringify(task)+').description');
  }
}
if(name==='tail-delivery'){
  const order='[...document.querySelectorAll(".turn-process-summary,.delivery-notice")].filter(n=>n.checkVisibility()).map(n=>n.matches(".delivery-notice")?n.lastElementChild.textContent:n.querySelector(".trace-title")?.textContent||n.querySelector(".background-task-action-heading")?.textContent).join("/")';
  const failed='.timeline-continuation .turn-process-items .background-task-action[data-task-id=b]';
  for(const phase of ['实时','收尾后']){
    await check(phase+'：群消息在后台结果前，后台仍折叠且无红字前缀',order+'==="Read/群消息/general-purpose 梳理后台事件 出错了" && !document.querySelector(".process-background-outcome") && !document.body.textContent.includes("后台：") && !document.querySelector('+JSON.stringify(failed)+')?.checkVisibility()');
    if(phase==='实时')await act('taskEvent({type:"reply",turn:tailReply})');
  }
  await shot(scene.replace(':','-')+'-folded');
  await showTaskRows();
  await check('展开后仍是原失败行，手机不新增详情入口','(()=>{const n=document.querySelector('+JSON.stringify(failed)+');return n.checkVisibility()&&n.textContent.includes("出错了")&&!!n.querySelector("button")==='+!mobile+'})()');
  if(!mobile){
    await act('document.querySelector('+JSON.stringify(failed+' button')+').click()');
    await check('桌面打开原任务详情','document.querySelector(".background-task-detail h2").textContent===taskItems[1].description');
  }
}
if(name.startsWith('thinking')){
  if(!board&&await js('!!document.querySelector(".turn-process-summary")'))await act('document.querySelector(".turn-process-summary").click()');
  await check('star present with no effort',board?'!!document.querySelector(".board-thought .thought-mark")&&!document.querySelector(".board-thought").textContent.includes("effort")':'!!document.querySelector(".thought-row .thought-mark")&&!document.querySelector(".thought-row").textContent.includes("effort")');
  await check('star is decorative and text-sized','(()=>{const n=document.querySelector(".thought-mark"),s=getComputedStyle(n);return n.getAttribute("aria-hidden")==="true"&&n.getAttribute("width")==="1em"&&n.getAttribute("height")==="1em"&&Math.abs(n.getBoundingClientRect().height-parseFloat(s.fontSize))<1})()');
  if(board)await check('board adds no disclosure triangle','!document.querySelector(".board-thought .thought-chevron")');
  else{
    if(name==='thinking-empty')await check('no text means no disclosure','document.querySelector(".thought-row").tagName==="DIV"&&!document.querySelector(".thought-row .thought-chevron")');
    else{await check('star first without a trailing triangle','(()=>{const n=document.querySelector(".thought-row summary");return n.firstElementChild.classList.contains("thought-mark")&&!n.querySelector(".thought-chevron")})()');await check('running opens, ended folds','document.querySelector("details.thought-row").open==='+ (name==='thinking-running'));}
  }
}
if(name==='continuation')await check('ordinary text continues without a heading while terminal keeps the arrow',board?'document.querySelector(".board-continuation").textContent.trim()==="↳"':'!document.querySelector(".timeline-continuation>.message-identity")&&document.querySelector(".timeline-continuation .message-markdown").textContent.includes("继续这一轮正文")');
if(name.startsWith('waiting')){
  await check('defaults folded','document.querySelector(".background-task-toggle").getAttribute("aria-expanded")==="false"&&!document.querySelector(".background-task-list")');
  if(name==='waiting-expanded'){await act('document.querySelector(".background-task-toggle").click()');await check('expands three','document.querySelectorAll(".background-task-list li").length===3');await act('document.querySelector(".background-task-toggle").click()');await check('folds again','!document.querySelector(".background-task-list")');await act('document.querySelector(".background-task-toggle").click()');}
  if(name==='waiting-focus'){
    w.webContents.focus();
    for(let i=0;i<80&&!await js('document.activeElement===document.querySelector(".background-task-toggle")');i++){w.webContents.sendInputEvent({type:'keyDown',keyCode:'Tab'});w.webContents.sendInputEvent({type:'keyUp',keyCode:'Tab'});await delay(15);}
    await check('Tab focus remains visible','(()=>{const n=document.querySelector(".background-task-toggle"),s=getComputedStyle(n);return document.activeElement===n&&n.matches(":focus-visible")&&s.outlineStyle==="none"&&s.boxShadow!=="none"&&s.boxShadow.includes("inset")})()');
  }
}
await check('correct content viewport',mobile?'innerWidth===390&&innerHeight===844':'innerWidth===1100&&innerHeight===900');
await shot(scene.replace(':','-'));
`;
const detailDriver = String.raw`
await act('document.querySelector("[data-window=one] .window-select").click()');
if(scene==='details:board')await act('document.querySelector("[aria-label=切换到终端]").click()');
if(scene==='details:narrow')await act('document.querySelector(".inspector-toggle").click()');
if(scene!=='details:board')await showTaskRows();
await act('document.querySelector(".background-task-action button").click()');
await check('detail is in browser area and top bar is gone','!!document.querySelector(".side-panel .background-task-detail")&&!document.querySelector(".background-task-tabs")&&![...document.querySelectorAll("button")].some(n=>n.textContent.trim()==="主对话")&&!!document.querySelector(".conversation-header")');
await check('main conversation stays mounted',scene==='details:board'?'!!document.querySelector(".terminal-board textarea")':'!!document.querySelector(".conversation-content")&&!!document.querySelector(".composer textarea")');
const title=await js('(()=>{const n=document.querySelector(".background-task-detail h2"),s=getComputedStyle(n),status=n.nextElementSibling;return {text:n.textContent,title:n.getAttribute("aria-description"),whiteSpace:s.whiteSpace,ellipsis:s.textOverflow,width:n.clientWidth,scroll:n.scrollWidth,max:parseFloat(s.maxWidth),font:parseFloat(s.fontSize),top:n.offsetTop,statusTop:status.offsetTop,statusFits:status.scrollWidth===status.clientWidth&&status.getBoundingClientRect().right<=n.parentElement.getBoundingClientRect().right}})()');
console.log('DETAIL_TITLE '+JSON.stringify({scene,...title}));
if(title.whiteSpace!=='nowrap'||title.ellipsis!=='ellipsis'||title.title!==title.text||title.width>title.max||title.max!==24*title.font||title.top!==title.statusTop||!title.statusFits)throw Error('title layout: '+JSON.stringify(title));
if(scene==='details:short'){if(title.text.length!==8||title.scroll>title.width)throw Error('short title clipped');}
else if(title.text.length!==80||title.scroll<=title.width)throw Error('long title not clipped');
if(scene==='details:mixed'){
  await act('document.querySelector(".side-panel-task-tab .close-button").click()');
  for(const path of ['A.md','B.md','C.md'])await act('window.openFileInSidePanel({deviceId:"local",location:"home",path:'+JSON.stringify(path)+'})');
  await act('document.querySelectorAll(".background-task-action button")[0].click()');
  await act('document.querySelectorAll(".background-task-action button")[1].click()');
  await act('document.querySelector(".side-panel-divider").dispatchEvent(new KeyboardEvent("keydown",{key:"End",bubbles:true}))');
  const order=await js('[...document.querySelectorAll(".side-panel-tabs>button,.side-panel-file-tab>button:first-child")].map(n=>n.getAttribute("aria-label"))');
  const tabBoxes=await js('[...document.querySelectorAll(".side-panel-task-tab")].map(n=>({width:n.getBoundingClientRect().width,right:n.getBoundingClientRect().right,buttonRight:n.lastElementChild.getBoundingClientRect().right,titleWidth:n.firstElementChild.lastElementChild.getBoundingClientRect().width,shortKindFits:n.querySelector(".background-task-kind").textContent!=="fork"||n.querySelector(".background-task-kind").scrollWidth<=n.querySelector(".background-task-kind").clientWidth,firstFlex:getComputedStyle(n.firstElementChild).flex}))');
  console.log('TASK_TAB_BOXES '+JSON.stringify(tabBoxes));
  if(tabBoxes.some(box=>box.buttonRight>box.right+1||box.titleWidth<=0||!box.shortKindFits))throw Error('task label or close button overflows its tab');
  await shot('mixed-before');
  await act('document.querySelectorAll(".side-panel-file-tab>button:first-child")[1].click()');
  await check('click middle file keeps all positions','JSON.stringify([...document.querySelectorAll(".side-panel-tabs>button,.side-panel-file-tab>button:first-child")].map(n=>n.getAttribute("aria-label")))==='+JSON.stringify(JSON.stringify(order)));
  await shot('mixed-after');
  await act('window.openFileInSidePanel({deviceId:"local",location:"home",path:"B.md",line:2})');
  await check('reopen updates without moving tabs','JSON.stringify([...document.querySelectorAll(".side-panel-tabs>button,.side-panel-file-tab>button:first-child")].map(n=>n.getAttribute("aria-label")))==='+JSON.stringify(JSON.stringify(order)));
  await act('document.querySelector(".side-panel-browser-tab").click()');
  await check('browser selection keeps order','JSON.stringify([...document.querySelectorAll(".side-panel-tabs>button,.side-panel-file-tab>button:first-child")].map(n=>n.getAttribute("aria-label")))==='+JSON.stringify(JSON.stringify(order)));
  await act('document.querySelector(".background-task-action button").click()');
  await check('reopen task neither duplicates nor moves','document.querySelectorAll(".side-panel-task-tab").length===2&&JSON.stringify([...document.querySelectorAll(".side-panel-tabs>button,.side-panel-file-tab>button:first-child")].map(n=>n.getAttribute("aria-label")))==='+JSON.stringify(JSON.stringify(order)));
  await check('task data never enters storage','![...Array(localStorage.length)].some((_,i)=>taskItems.some(task=>localStorage.getItem(localStorage.key(i)).includes(task.description)))');
}
const geometry=await js('(()=>{const p=document.querySelector(".side-panel").getBoundingClientRect(),n=document.querySelector(".composer textarea,.terminal-board textarea"),i=n.getBoundingClientRect();return {width:innerWidth,overlay:document.querySelector(".side-panel").classList.contains("is-overlay"),overlap:Math.max(0,Math.min(p.right,i.right)-Math.max(p.left,i.left)),sidebarHidden:document.querySelector(".desktop").classList.contains("sidebar-hidden"),inspectorOpen:document.querySelector(".inspector-toggle").getAttribute("aria-expanded")}})()');
console.log('DETAIL_LAYOUT '+JSON.stringify({scene,...geometry}));
if(scene==='details:narrow'&&(geometry.width!==1100||!geometry.sidebarHidden||geometry.inspectorOpen!=='false'))throw Error('C-001 narrow layout changed');
if(geometry.overlay||geometry.overlap>0)throw Error('detail overlaps main input');
await shot(scene.replace(':','-'));
`;
const floatingDriver = String.raw`
await act('document.querySelector("[data-window=one] .window-select").click()');
await act('document.querySelector("[aria-label=打开浏览器]").click()');
await check('first opening without a selected tag shows browser','browserProbe.visible&&!!document.querySelector(".browser-addressbar")');
await check('no page-title row or idle footer under the address bar','!document.querySelector(".browser-heading")&&!!document.querySelector(".browser-addressbar")&&!document.querySelector(".browser-page-title")&&!document.querySelector(".browser-footer")');
const button=label=>'[...document.querySelectorAll(".side-panel-titlebar button")].find(n=>n.getAttribute("aria-label")==='+JSON.stringify(label)+').click()';
const down=async()=>{const p=await js('(()=>{const r=document.querySelector(".side-panel-grip").getBoundingClientRect();return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)}})()');w.webContents.sendInputEvent({type:'mouseMove',...p});w.webContents.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,...p});await delay(60);return p;};
const up=async p=>{w.webContents.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,...p});await delay(100)};
const move=async(p,dx,dy)=>{w.webContents.sendInputEvent({type:'mouseMove',modifiers:['leftButtonDown'],x:p.x+dx,y:p.y+dy});await delay(20)};
await act('(()=>{const n=document.querySelector("[aria-label=网址]");n.focus();Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(n,"unfinished-address");n.dispatchEvent(new Event("input",{bubbles:true}))})()');
let p=await down();
await check('drag shows one screenshot and hides native page','document.querySelectorAll(".browser-drag-preview").length===1&&browserProbe.captures===1&&!browserProbe.visible');
for(let i=0;i<50;i++)await move(p,-40-i,10);
await check('50 frames still capture once','browserProbe.captures===1&&!!document.querySelector(".side-panel.is-floating")');
await shot('dragging');await up({x:p.x-89,y:p.y+10});
await check('pointerup restores native page and drops screenshot','browserProbe.visible&&!document.querySelector(".browser-drag-preview")');
await check('address draft survives layout state events','document.querySelector("[aria-label=网址]").value==="unfinished-address"');
for(const end of ['pointercancel','lostpointercapture','blur','Escape']){
 p=await down();await check('preview before '+end,'!!document.querySelector(".browser-drag-preview")&&!browserProbe.visible');
 await act(end==='blur'?'window.dispatchEvent(new Event("blur"))':end==='Escape'?'window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))':'document.querySelector(".side-panel-titlebar").dispatchEvent(new PointerEvent('+JSON.stringify(end)+',{pointerId:1,bubbles:true}))');
 await check(end+' restores native page','browserProbe.visible&&!document.querySelector(".browser-drag-preview")');await up(p);
}
await act('browserProbe.defer=true');p=await down();await up(p);await act('browserProbe.resolve({ok:true,value:browserProbe.image})');
await check('late screenshot after drag is discarded','!document.querySelector(".browser-drag-preview")&&browserProbe.visible');
p=await down();await act('void(window.previousCapture=browserProbe.resolve)');await up(p);p=await down();await act('previousCapture({ok:true,value:browserProbe.image})');await check('previous drag image cannot fill the next drag','!document.querySelector(".browser-drag-preview")&&!browserProbe.visible');await act('browserProbe.resolve({ok:true,value:browserProbe.image})');await check('current drag accepts its own image','!!document.querySelector(".browser-drag-preview")');await up(p);
await act('browserProbe.defer=false;browserProbe.fail=true');p=await down();await move(p,-12,8);
await check('capture failure keeps drag alive without image','!document.querySelector(".browser-drag-preview")&&!browserProbe.visible');await up({x:p.x-12,y:p.y+8});await check('failure ends with native page restored','browserProbe.visible');await act('browserProbe.fail=false');
const resizeBefore=await js('(()=>{const r=document.querySelector(".side-panel").getBoundingClientRect();return {width:r.width,height:r.height,captures:browserProbe.captures}})()');
const corner=await js('(()=>{const r=document.querySelector(".side-panel-resize.edge-nw").getBoundingClientRect();return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)}})()');w.webContents.sendInputEvent({type:'mouseMove',...corner});w.webContents.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,...corner});await delay(60);await move(corner,24,18);await check('corner resize uses one preview','browserProbe.captures==='+ (resizeBefore.captures+1)+'&&!!document.querySelector(".browser-drag-preview")&&!browserProbe.visible');await up({x:corner.x+24,y:corner.y+18});await check('corner resizes without losing page','(()=>{const r=document.querySelector(".side-panel").getBoundingClientRect();return r.width==='+ (resizeBefore.width-24)+'&&r.height==='+ (resizeBefore.height-18)+'&&browserProbe.visible&&!document.querySelector(".browser-drag-preview")})()');
p=await down();await act('document.querySelector("[data-window=two] .window-select").click()');await check('window switch ends drag','browserProbe.visible&&!document.querySelector(".browser-drag-preview")');await up(p);await act('document.querySelector("[data-window=one] .window-select").click()');
const before=await js('(()=>{const p=document.querySelector(".side-panel").getBoundingClientRect();return [p.x,p.y,p.width,p.height]})()');
await act(button('铺满'));await check('full covers renderer including header','(()=>{const p=document.querySelector(".side-panel").getBoundingClientRect();return p.x===0&&p.y===0&&p.width===innerWidth&&p.height===innerHeight})()');await shot('full');
await act(button('还原'));await check('restore returns exact floating rectangle','JSON.stringify((()=>{const p=document.querySelector(".side-panel").getBoundingClientRect();return [p.x,p.y,p.width,p.height]})())==='+JSON.stringify(JSON.stringify(before)));await shot('floating');
await act('(()=>{const d=document.createElement("dialog");d.textContent="确认卡片";document.getElementById("root").append(d);d.showModal()})()');await check('modal hides native page','!browserProbe.visible');await shot('approval');await act('document.querySelector("dialog").close();document.querySelector("dialog").remove()');await check('modal close restores native page','browserProbe.visible');
w.setContentSize(1120,600);await delay(200);await check('wide resize clamps the whole titlebar','(()=>{const p=document.querySelector(".side-panel").getBoundingClientRect(),a=document.querySelector(".side-panel-workspace").getBoundingClientRect();return innerWidth>1100&&p.left>=a.left&&p.right<=a.right&&p.top>=a.top&&p.bottom<=a.bottom})()');
w.setContentSize(1100,900);await delay(200);
const inputHit='(()=>{const n=document.querySelector(".composer textarea"),r=n.getBoundingClientRect();return [r.left+2,(r.left+r.right)/2,r.right-2].every(x=>document.elementFromPoint(x,r.top+r.height/2)===n)})()';
p=await down();await move(p,0,2000);await up({x:p.x,y:p.y+2000});await check('1100 floating input remains clickable below the panel',inputHit+'&&document.querySelector(".side-panel").getBoundingClientRect().bottom<document.querySelector(".composer").getBoundingClientRect().top');await act(button('停回右边'));await check('1100 docked browser fills the vertical space beside the clickable input',inputHit+'&&(()=>{const p=document.querySelector(".side-panel").getBoundingClientRect(),c=document.querySelector(".composer").getBoundingClientRect();return p.left>=c.right&&p.bottom>c.top&&!document.querySelector(".side-panel.is-overlay")})()');await check('C-001 docked narrow buttons','![...document.querySelectorAll(".side-panel-titlebar button")].some(n=>n.getAttribute("aria-label")==="停回右边")');await shot('narrow');
p=await down();await act('window.openFileInSidePanel({deviceId:"local",location:"home",path:"reading.txt"})');await check('opening file ends browser drag','!document.querySelector(".browser-drag-preview")&&!browserProbe.visible');await up(p);
const fileCaptures=await js('browserProbe.captures');p=await down();await move(p,-20,0);await up({x:p.x-20,y:p.y});await check('file drag never captures browser','browserProbe.captures==='+fileCaptures+'&&!!document.querySelector(".file-source")');await act('document.querySelector(".file-source").scrollTop=220');await check('file reached nonzero scroll','document.querySelector(".file-source").scrollTop===220');
await act('document.querySelector(".side-panel-browser-tab").click()');await act('document.querySelector(".side-panel-file-tab>button").click()');await check('file reading position restored','document.querySelector(".file-source").scrollTop===220');await shot('files');
await act(button('收起'));await act('document.querySelector("[aria-label=打开浏览器]").click()');await check('file reopened at the same reading position','document.querySelector(".side-panel-file-tab>button").getAttribute("aria-selected")==="true"&&document.querySelector(".file-source")?.scrollTop===220&&!browserProbe.visible');
await act('window.openFileInSidePanel({deviceId:"local",location:"home",path:"reading.md"})');await check('Markdown opens formatted by default','!!document.querySelector(".file-preview-mode[aria-pressed=false]")&&!!document.querySelector(".document-scroll")');await act('document.querySelector(".document-scroll").scrollTop=260');await check('Markdown reached nonzero formatted scroll','document.querySelector(".document-scroll").scrollTop===260');await act('document.querySelector(".side-panel-browser-tab").click()');await act('document.querySelector(".side-panel-tab-select[aria-label=\\"reading.md\\"]").click()');await check('Markdown returns formatted at the same position','!!document.querySelector(".document-scroll")&&document.querySelector(".document-scroll").scrollTop===260');
await showTaskRows();await act('document.querySelector(".background-task-action button").click()');await act('(()=>{const n=document.querySelector(".background-task-output");n.dispatchEvent(new WheelEvent("wheel",{bubbles:true,cancelable:true,deltaY:-120}));n.scrollTop=180;n.dispatchEvent(new Event("scroll"));n.dispatchEvent(new Event("scrollend"));})()');await check('task reached nonzero scroll','document.querySelector(".background-task-output").scrollTop===180');await act('document.querySelector(".side-panel-browser-tab").click()');await act('document.querySelector(".side-panel-task-tab>button").click()');await check('task reading position restored','document.querySelector(".background-task-output").scrollTop===180');await shot('task');
await act(button('收起'));await check('collapse keeps tasks running','document.querySelector(".side-panel").hidden&&stopRequests===0&&browserProbe.destroyed===0');await shot('collapsed');await act('document.querySelector("[aria-label=打开浏览器]").click()');await check('task reopened at the same reading position','!document.querySelector(".side-panel").hidden&&document.querySelector(".side-panel-task-tab>button").getAttribute("aria-selected")==="true"&&document.querySelector(".background-task-output")?.scrollTop===180&&!browserProbe.visible&&stopRequests===0');await act('document.querySelector(".side-panel-browser-tab").click()');await check('explicit browser tab still selects browser','browserProbe.visible&&!document.querySelector(".background-task-detail")&&stopRequests===0');await act(button('收起'));await act('browserProbe.holdNavigation=true');await act('document.querySelector(".conversation-content a[href=\\"https://fixture.invalid/next\\"]").click()');await check('explicit message link while collapsed opens browser before the page finishes loading','!document.querySelector(".side-panel").hidden&&document.querySelector(".side-panel-browser-tab").getAttribute("aria-selected")==="true"&&browserProbe.visible&&browserProbe.navigated==="https://fixture.invalid/next"&&!!document.querySelector(".browser-spinner")&&!!document.querySelector(".browser-addressbar [aria-label=停止载入]")');await shot('link-loading');await act('browserProbe.finishNavigation()');await check('finished navigation stops the spinner and names the page on the browser tab','!document.querySelector(".browser-spinner")&&!!document.querySelector(".browser-addressbar [aria-label=刷新]")&&document.querySelector(".side-panel-browser-tab .side-panel-tab-title")?.textContent==="Local fixture"');
w.setContentSize(1400,900);await delay(200);p=await down();const dockX=await js('Math.round(document.querySelector(".side-panel-workspace").getBoundingClientRect().right-10)');await move(p,dockX-p.x,0);await up({x:dockX,y:p.y});await check('drag to right edge docks','!document.querySelector(".side-panel.is-floating")&&!document.querySelector(".side-panel.is-overlay")');await check('wide docked does not overlap input','(()=>{const p=document.querySelector(".side-panel").getBoundingClientRect(),n=document.querySelector(".composer textarea").getBoundingClientRect();return p.left>=n.right})()');await shot('dock');
`;
const dividerDriver = String.raw`
await act('document.querySelector("[data-window=one] .window-select").click()');
await act('document.querySelector("[aria-label=打开浏览器]").click()');
const folded='document.querySelector(".desktop:not([hidden])").classList.contains("sidebar-hidden")',width='Math.round(document.querySelector(".side-panel").getBoundingClientRect().width)';
const expect=async(label,expression,want)=>{const got=await js(expression);if(got!==want)throw Error(label+': got '+JSON.stringify(got)+', want '+JSON.stringify(want))};
await check('1280 with the default browser folds the left column',folded);
await expect('the browser column takes its width plus the gap the fold rule counts','(()=>{const r=n=>document.querySelector(n).getBoundingClientRect();return Math.round(r(".side-panel-workspace").right-r(".side-panel-divider").left-r(".side-panel").width)})()',${BROWSER_GAP});
const start=await js(width),grip=await js('(()=>{const r=document.querySelector(".side-panel-divider").getBoundingClientRect();return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)}})()');
w.webContents.sendInputEvent({type:'mouseMove',...grip});w.webContents.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,...grip});await delay(60);
await act('document.addEventListener("pointermove",e=>{if(e.buttons)window.pressedX=Math.round(e.clientX)},true)');
const drag=async dx=>{const x=grip.x+dx;await act('window.pressedX=null');for(let i=0;i<20&&await js('window.pressedX')!==x;i++){w.webContents.sendInputEvent({type:'mouseMove',button:'left',modifiers:['leftButtonDown'],x,y:grip.y});await delay(50)}if(await js('window.pressedX')!==x)throw Error('a pressed move to '+dx+' never reached the page');await delay(100)};
await drag(0);await expect('holding still keeps the width',width,start);
await drag(10);await expect('the first step moves the edge by exactly the pointer distance',width,start-10);
await drag(70);await check('narrowing past the line brings the left column back','!'+folded);
await drag(110);await expect('the same drag keeps following the pointer after the column returns',width,start-110);
await drag(0);await expect('dragging back to the start without letting go restores the width',width,start);await check('and folds the left column again',folded);
await drag(110);w.webContents.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,x:grip.x+110,y:grip.y});await delay(150);
await expect('releasing keeps the dragged width',width,start-110);await check('and the left column stays back','!'+folded);
`;
const pickDriver = String.raw`
await act('document.querySelector("[data-window=one] .window-select").click()');
await act('document.querySelector(".inspector-toggle").click()');
const shell='document.querySelector(".desktop:not([hidden])").classList',float=async label=>{await act('document.querySelector(".window-sidebar-toggle").click()');await check(label+': the folded column floats',shell+'.contains("sidebar-floating")')};
await check('960 with the order panel folds the left column',shell+'.contains("sidebar-hidden")');
await float('session');await act('document.querySelector("[data-window=one] .window-select").click()');await check('picking the session already open puts the column back','!'+shell+'.contains("sidebar-floating")');
await float('group tab');await act('[...document.querySelectorAll(".tabs button")].find(n=>n.textContent.startsWith("group")).click()');await check('opening the group tab only swaps the list, the column keeps floating',shell+'.contains("sidebar-floating")');await act('document.querySelector(".sidebar .session").click()');await check('picking a group from the list puts the column back','!'+shell+'.contains("sidebar-floating")');
await float('group');await act('document.querySelector(".sidebar .session.selected").click()');await check('picking the group already open puts the column back','!'+shell+'.contains("sidebar-floating")');
await check('the order panel stayed open the whole time','document.querySelector(".inspector-toggle").getAttribute("aria-expanded")==="true"');
`;
const inputLayoutDriver = String.raw`
await act('document.querySelector("[data-window=one] .window-select").click()');
await act('document.querySelector("[aria-label=打开浏览器]").click()');
w.setContentSize(1100,900);await delay(200);
if(scene.endsWith(':floating')){
 const p=await js('(()=>{const r=document.querySelector(".side-panel-grip").getBoundingClientRect();return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)}})()');
 w.webContents.sendInputEvent({type:'mouseMove',...p});w.webContents.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,...p});await delay(60);w.webContents.sendInputEvent({type:'mouseMove',modifiers:['leftButtonDown'],x:p.x-40,y:p.y});await delay(60);w.webContents.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,x:p.x-40,y:p.y});await delay(120);
}
await check('input lifecycle keeps selected layout','document.querySelector(".side-panel").classList.contains("is-floating")==='+scene.endsWith(':floating'));
const fill=async value=>act('(()=>{const n=document.querySelector(".composer textarea,.board-composer textarea");Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(n,'+JSON.stringify(value)+');n.dispatchEvent(new Event("input",{bubbles:true}))})()');
const measure=async(label,selector='.composer')=>{
 const result=await js('(()=>{const c=document.querySelector('+JSON.stringify(selector)+'),n=c.querySelector("textarea"),p=document.querySelector(".side-panel").getBoundingClientRect(),b=c.getBoundingClientRect(),r=n?.getBoundingClientRect();return {above:p.bottom<b.top,beside:p.left>=b.right&&p.bottom>b.top,inputHeight:r?.height,hits:r?[r.left+2,(r.left+r.right)/2,r.right-2].map(x=>document.elementFromPoint(x,r.top+r.height/2)===n):[]}})()');
 console.log('INPUT_LIFECYCLE '+JSON.stringify({scene,label,...result}));
 if(!(scene.endsWith(':floating')?result.above:result.beside)||!result.hits.every(Boolean))throw Error(label+' input band and left middle right remain clickable');
 return result;
};
const stretchFloating=async()=>{
 if(!scene.endsWith(':floating'))return;
 const p=await js('(()=>{const r=document.querySelector(".side-panel-resize.edge-s").getBoundingClientRect();return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)}})()');
 w.webContents.sendInputEvent({type:'mouseMove',...p});w.webContents.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,...p});await delay(60);w.webContents.sendInputEvent({type:'mouseMove',modifiers:['leftButtonDown'],x:p.x,y:p.y+2000});await delay(60);w.webContents.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,x:p.x,y:p.y+2000});await delay(120);
};
const short=await measure('first-window-short');await fill('line\n'.repeat(8));const long=await measure('first-window-grown');if(long.inputHeight<=short.inputHeight)throw Error('control input must grow');
await fill('');await act('void(window.firstComposer=document.querySelector(".composer"))');
await act('document.querySelector("[data-window=two] .window-select").click()');await check('switch really replaces composer','window.firstComposer!==document.querySelector(".composer")&&!window.firstComposer.isConnected');
await stretchFloating();const switchedShort=await measure('second-window-short');await fill('line\n'.repeat(8));const switchedLong=await measure('B1 switched-window-grown');if(switchedLong.inputHeight<=switchedShort.inputHeight)throw Error('switched input must grow');await shot(scene.replace(':','-')+'-switched-long');
await fill('');await measure('second-window-shrunk');
await act('(()=>{const data=new DataTransfer();data.items.add(new File(["fixture"],"one.txt",{type:"text/plain"}));data.items.add(new File(["fixture"],"two.txt",{type:"text/plain"}));document.querySelector(".composer textarea").dispatchEvent(new ClipboardEvent("paste",{bubbles:true,cancelable:true,clipboardData:data}))})()');
await check('two draft attachments added through paste','document.querySelectorAll(".desktop-private-attachments .attachment-card").length===2');
await stretchFloating();
await check('panel clears draft attachments and remove buttons hit themselves','(()=>{const list=document.querySelector(".desktop-private-attachments .attachment-list"),p=document.querySelector(".side-panel").getBoundingClientRect();const l=list.getBoundingClientRect();return (p.bottom<l.top||p.left>=l.right)&&[...list.querySelectorAll(".remove-attachment")].every(n=>{const r=n.getBoundingClientRect();return document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)===n})})()');
await shot(scene.replace(':','-')+'-attachments');
await act('document.querySelector(".desktop-private-attachments .remove-attachment").click()');await act('document.querySelector(".desktop-private-attachments .remove-attachment").click()');
await check('removing all attachments preserves input layout','!document.querySelector(".desktop-private-attachments .attachment-list")');
await act('document.querySelector("[aria-label=切换到终端]").click()');await stretchFloating();await measure('terminal-replaced','.board-composer');await act('document.querySelector(".board-composer textarea").style.height="140px"');await measure('terminal-resized','.board-composer');
await act('void(window.firstBoardComposer=document.querySelector(".board-composer"))');await act('document.querySelector("[data-window=one] .window-select").click()');await fill('line\n'.repeat(8));await measure('conversation-returned');
await act('document.querySelector("[data-window=two] .window-select").click()');await check('switch really replaces board composer','window.firstBoardComposer!==document.querySelector(".board-composer")&&!window.firstBoardComposer.isConnected');await act('document.querySelector(".board-composer textarea").style.height="140px"');await measure('terminal-switched-resized','.board-composer');
await act('window.collectWindow("two")');await check('collected side keeps its composer and shows the resume hint','!!document.querySelector(".composer-stack textarea")&&document.querySelector(".composer-stack textarea").placeholder.includes("这只副窗收了")&&!document.querySelector(".collected-side-notice")&&!document.querySelector(".board-composer")');await stretchFloating();await measure('collected-composer','.composer');
await act('window.collectWindow("one")');await check('uncollected restores terminal input','!!document.querySelector(".board-composer")&&!document.querySelector(".collected-side-notice")');await act('document.querySelector("[aria-label=回到对话]").click()');await fill('line\n'.repeat(8));await measure('conversation-after-collected');await shot(scene.replace(':','-'));
`;
const taskGalleryDriver = String.raw`
await act('document.querySelector("[data-window=one] .window-select").click()');
await showTaskRows(); await act('document.querySelector(".background-task-action button").click()');
const p=await js('(()=>{const r=document.querySelector(".side-panel-grip").getBoundingClientRect();return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)}})()');
w.webContents.sendInputEvent({type:'mouseMove',...p});w.webContents.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,...p});await delay(80);w.webContents.sendInputEvent({type:'mouseMove',modifiers:['leftButtonDown'],x:p.x-180,y:p.y+20});await delay(80);w.webContents.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,x:p.x-180,y:p.y+20});await delay(120);
await check('task floats without a browser capture','!!document.querySelector(".side-panel.is-floating .background-task-detail")&&browserProbe.captures===0&&!!document.querySelector(".composer textarea")');
await shot('11-task');
`;
const popoutFixtureSetup = String.raw`
popout={window:null,getState(){return {open:!!this.window&&!this.window.isDestroyed()}},focus(){if(this.window){this.window.show();this.window.focus()}return {ok:true}},recall(){w.webContents.send('fixture:return',{id:this.window.id});return {ok:true}},finishReturn(id){if(id!==this.window.id)throw Error('wrong fixture return');this.window.destroy();return {ok:true}}};
w.webContents.setWindowOpenHandler(details=>{
 if(details.url!=='about:blank'||details.frameName!=='mousecrew-browser-popout'||popout.getState().open)return {action:'deny'};
 return {action:'allow',overrideBrowserWindowOptions:{width:760,height:640,webPreferences:{preload:undefined,contextIsolation:true,nodeIntegration:false,sandbox:true}},createWindow:options=>{
  const child=new BrowserWindow({...options,show:false,webPreferences:{...options.webPreferences,preload:undefined}});popout.window=child;child.webContents.setBackgroundThrottling(false);child.showInactive();
  child.on('close',event=>{event.preventDefault();popout.recall()});child.on('closed',()=>{popout.window=null;w.webContents.send('fixture:state',{open:false})});
  child.webContents.on('console-message',event=>consoleMessages.push({level:event.level,message:event.message}));w.webContents.send('fixture:state',{open:true});return child.webContents;
 }};
});
for(const [channel,handler]of [['fixture:state',()=>({ok:true,value:popout.getState()})],['fixture:recall',()=>{popoutFixtureCalls.recalls++;return popout.recall()}],['fixture:returned',id=>popout.finishReturn(id)],['fixture:focus',()=>{popoutFixtureCalls.focuses++;return popout.focus()}]])ipcMain.handle(channel,(event,...args)=>{if(event.sender!==w.webContents)throw Error('wrong fixture sender');return handler(...args)});
w.on('close',()=>{if(popout.getState().open)popout.window.destroy()});
`;
const popoutDriver = String.raw`
await act('document.querySelector("[data-sidebar-device=local] [data-window=one] .window-select").click()');
await act('document.querySelector(".desktop[data-device=local] [aria-label=打开浏览器]").click()');
const localButton=label=>'[...document.querySelectorAll(".desktop[data-device=local] .side-panel-titlebar button")].find(n=>n.getAttribute("aria-label")==='+JSON.stringify(label)+').click()';
const childJs=s=>popout.window.webContents.executeJavaScript(s),childAct=async s=>{await childJs(s);await delay(120)},childCheck=async(label,s)=>{if(!await childJs(s))throw Error(label)};
const p=await js('(()=>{const r=document.querySelector(".desktop[data-device=local] .side-panel-grip").getBoundingClientRect();return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)}})()');
w.webContents.sendInputEvent({type:'mouseMove',...p});w.webContents.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,...p});await delay(60);w.webContents.sendInputEvent({type:'mouseMove',modifiers:['leftButtonDown'],x:p.x-90,y:p.y+20});await delay(60);w.webContents.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,x:p.x-90,y:p.y+20});await delay(120);
const shape=await js('(()=>{const r=document.querySelector(".desktop[data-device=local] .side-panel").getBoundingClientRect();return [r.x,r.y,r.width,r.height]})()');
await act('window.openFileInSidePanel({deviceId:"local",location:"home",path:"reading.txt"})');
await act('document.querySelector(".file-source").scrollTop=220;void(window.keptFile=document.querySelector(".file-source"))');
await act(localButton('弹出'));
if(!popout.getState().open)throw Error('file popout not created');
await check('only placeholder remains in main','!document.querySelector(".desktop[data-device=local] .side-panel")&&document.querySelector(".side-panel-placeholder").textContent==="已弹出 ·收回"');
await childCheck('file keeps reading position after adopt','document.querySelector(".file-source").scrollTop===220&&!window.popoutFixture');
await childAct('document.querySelector(".file-source").scrollTop=310;[...document.querySelectorAll(".side-panel-titlebar button")].find(n=>n.getAttribute("aria-label")==="收回").click()');
await check('child return button restores the exact file node and position','window.keptFile===document.querySelector(".file-source")&&document.querySelector(".file-source").scrollTop===310');
if(popout.getState().open)throw Error('child return button did not close child');
await check('return preserves nondefault floating shape','JSON.stringify((()=>{const r=document.querySelector(".desktop[data-device=local] .side-panel").getBoundingClientRect();return [r.x,r.y,r.width,r.height]})())==='+JSON.stringify(JSON.stringify(shape)));
await showTaskRows();await act('document.querySelector("[data-device=local] .background-task-action button").click()');
await act('(()=>{const n=document.querySelector(".background-task-output");n.dispatchEvent(new WheelEvent("wheel",{bubbles:true,cancelable:true,deltaY:-120}));n.scrollTop=180;n.dispatchEvent(new Event("scroll"));n.dispatchEvent(new Event("scrollend"));})()');
await act(localButton('弹出'));await childCheck('task reading position survives adopt','document.querySelector(".background-task-output").scrollTop===180');
popout.focus();await childAct('document.querySelector(".background-task-compose textarea").focus()');await popout.window.webContents.insertText('跨窗补一句');await delay(120);
await childCheck('supplement accepts native text after adopt','document.querySelector(".background-task-compose textarea").value==="跨窗补一句"');
await act('document.querySelector(".side-panel-placeholder button").click()');
await check('main return keeps task reading and controlled draft','document.querySelector(".background-task-output").scrollTop===180&&document.querySelector(".background-task-compose textarea").value==="跨窗补一句"');
await act('document.querySelector(".background-task-compose").dispatchEvent(new Event("submit",{bubbles:true,cancelable:true}))');await check('supplement still goes through the owner conversation','transferred.id==="one"&&transferred.text.includes("跨窗补一句")&&stopRequests===0');
await act('document.querySelector(".side-panel-browser-tab").click()');await act(localButton('弹出'));
const counts=()=>BrowserWindow.getAllWindows().filter(n=>!n.isDestroyed()).length;
if(counts()!==2)throw Error('expected exactly main and one popout');
const expectedBounds=async()=>childJs('(()=>{const r=document.querySelector(".browser-viewport").getBoundingClientRect(),x=Math.max(0,Math.ceil(r.left)),y=Math.max(0,Math.ceil(r.top));return {x,y,width:Math.min(innerWidth,Math.floor(r.right))-x,height:Math.min(innerHeight,Math.floor(r.bottom))-y}})()');
const childState=async()=>JSON.stringify({shown:popout.window.isVisible(),throttled:popout.window.webContents.getBackgroundThrottling(),...await childJs('new Promise(r=>{const visibility=document.visibilityState,focused=document.hasFocus();let frame=false;requestAnimationFrame(()=>{frame=true});setTimeout(()=>r({visibility,focused,frame}),500)})')});
{const sent=JSON.stringify(await js('browserProbe.bounds')),slot=JSON.stringify(await expectedBounds());if(sent!==slot)throw Error('real child slot bounds differ from sent bounds: sent '+sent+', slot '+slot+', child '+await childState());}
popout.window.setContentSize(620,700);await delay(240);{const sent=JSON.stringify(await js('browserProbe.bounds')),slot=JSON.stringify(await expectedBounds());if(sent!==slot)throw Error('resize must follow child slot: sent '+sent+', slot '+slot+', child '+await childState());}
await act('(()=>{const d=document.createElement("dialog");d.textContent="main only";document.getElementById("root").append(d);d.showModal()})()');await check('main modal does not hide child browser','browserProbe.visible');await act('document.querySelector("dialog").close();document.querySelector("dialog").remove()');
popout.focus();await childAct('document.querySelector("[aria-label=网址]").focus()');await popout.window.webContents.insertText('地址草稿');await delay(120);const address=await childJs('document.querySelector("[aria-label=网址]").value');if(!address.includes('地址草稿'))throw Error('child address accepts native text');
await act('document.querySelector(".desktop[data-device=local] [aria-label=收起浏览器和文件]").click()');await check('collapse only hides placeholder','document.querySelector(".side-panel-placeholder")?.hidden===true');if(!popout.getState().open||counts()!==2||popoutFixtureCalls.recalls!==2)throw Error('collapse closed popout');
await act('document.querySelector(".desktop[data-device=local] [aria-label=打开浏览器]").click()');await check('reopen restores placeholder only','!document.querySelector(".side-panel-placeholder").hidden&&!document.querySelector(".desktop[data-device=local] .side-panel")');
await act('window.openFileInSidePanel({deviceId:"remote",location:"home",path:"remote.txt"})');await check('remote remains in main with no popout control','!document.querySelector(".desktop[data-device=remote]").hidden&&!!document.querySelector(".desktop[data-device=remote] .side-panel")&&![...document.querySelectorAll(".desktop[data-device=remote] .side-panel-titlebar button")].some(n=>n.getAttribute("aria-label")==="弹出")');if(!popout.getState().open)throw Error('device switch closed child');
await act('document.querySelector(".desktop:not([hidden]) [data-sidebar-device=local] [data-window=one] .window-select").click()');await check('switch back shows placeholder','!document.querySelector(".desktop[data-device=local]").hidden&&!document.querySelector(".side-panel-placeholder").hidden');
const focused=popoutFixtureCalls.focuses;await act('window.openFileInSidePanel({deviceId:"local",location:"home",path:"reading.txt"})');await childCheck('opening file while popped selects child tag','!!document.querySelector(".file-source")');if(popoutFixtureCalls.focuses<=focused)throw Error('opening a file must focus child');
await childAct('document.querySelector(".side-panel-browser-tab").click()');await childCheck('address draft survives label switch','document.querySelector("[aria-label=网址]").value==='+JSON.stringify(address));
popout.window.close();await delay(240);if(popout.getState().open||counts()!==1)throw Error('window close did not recall');await check('window close preserves address draft in main','document.querySelector(".desktop[data-device=local] [aria-label=网址]").value==='+JSON.stringify(address));
await act(localButton('弹出'));popout.window.destroy();await delay(240);await check('system direct close recovers portal to main','!!document.querySelector(".desktop[data-device=local] .side-panel")&&!document.querySelector(".side-panel-placeholder")');if(counts()!==1)throw Error('system close left another window');
console.log('POPOUT_APP_PASS '+JSON.stringify({windows:counts(),shape,address,recalls:popoutFixtureCalls.recalls,focuses:popoutFixtureCalls.focuses}));
`;
function trackPortalObservers(main) {
  const observed = new Map(), crossings = [];
  const label = node => node.className || node.tagName;
  function watch(view) {
    const Native = view.ResizeObserver;
    view.ResizeObserver = class extends Native {
      observe(node, options) {
        if (!observed.has(this)) observed.set(this, new Set());
        observed.get(this).add(node);
        if (node.ownerDocument !== view.document) crossings.push(label(node));
        super.observe(node, options);
      }
      unobserve(node) { observed.get(this)?.delete(node); super.unobserve(node); }
      disconnect() { observed.delete(this); super.disconnect(); }
    };
    const adopt = view.Document.prototype.adoptNode;
    view.Document.prototype.adoptNode = function (node) {
      if (node.ownerDocument !== this) {
        for (const targets of observed.values()) for (const target of targets) {
          if (node.contains(target)) crossings.push(label(target));
        }
      }
      return adopt.call(this, node);
    };
  }
  watch(main);
  const open = main.open;
  main.open = function (...args) {
    const child = open.apply(this, args);
    if (child && args[1] === 'mousecrew-browser-popout') watch(child);
    return child;
  };
  main.portalObservers = { crossings, has: node => [...observed.values()].some(targets => targets.has(node)) };
}
const observerPopoutDriver = String.raw`
await act('document.querySelector("[data-sidebar-device=local] [data-window=one] .window-select").click()');
await showTaskRows();await act('document.querySelector("[data-device=local] .background-task-action button").click()');
await check('observe task and browser slots before moving','portalObservers.has(document.querySelector(".background-task-output"))&&portalObservers.has(document.querySelector(".browser-viewport"))');
await act('window.keptOutput=document.querySelector(".background-task-output");keptOutput.dispatchEvent(new WheelEvent("wheel",{bubbles:true,cancelable:true,deltaY:120}));keptOutput.scrollTop=keptOutput.scrollHeight;keptOutput.dispatchEvent(new Event("scroll"));keptOutput.dispatchEvent(new Event("scrollend"));[...document.querySelectorAll(".side-panel-titlebar button")].find(n=>n.getAttribute("aria-label")==="弹出").click()');
if(!popout.getState().open)throw Error('task popout not created');
const childJs=s=>popout.window.webContents.executeJavaScript(s);
const assertObserverHost=async step=>{const crossings=await js('portalObservers.crossings');if(crossings.length)throw Error(step+': ResizeObserver crossed windows: '+crossings.join(', '))};
await assertObserverHost('popout');
for(const height of [540,700]){
  popout.window.setContentSize(760,height);
  await childJs('new Promise((resolve,reject)=>{const target='+height+';let done=false;const near=()=>Math.abs(innerHeight-target)<=2;const settle=()=>{if(done)return;done=true;clearTimeout(timer);removeEventListener("resize",onResize);requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))};const onResize=()=>{if(near())settle()};const timer=setTimeout(()=>{removeEventListener("resize",onResize);reject(Error("popout did not reach height "+target+": innerHeight "+innerHeight))},5000);if(near())settle();else addEventListener("resize",onResize)})');
  if(!await childJs('(()=>{const n=document.querySelector(".background-task-output");return n.scrollHeight>n.clientHeight&&n.scrollHeight-n.clientHeight-n.scrollTop<2})()'))throw Error('following task must stay at the bottom during resize');
}
await check('both targets are observed in the popout','portalObservers.has(keptOutput)&&portalObservers.has(keptOutput.ownerDocument.querySelector(".browser-viewport"))');
await act('document.querySelector(".side-panel-placeholder button").click()');
await assertObserverHost('recall');
await check('recall keeps and observes the same output in main','keptOutput===document.querySelector(".background-task-output")&&portalObservers.has(keptOutput)&&portalObservers.has(document.querySelector(".browser-viewport"))');
`;
const displayCases = ['launch-one', 'launch-three', 'completed', 'failed', 'stopped', 'unknown', 'thinking-running', 'thinking-done', 'thinking-empty', 'continuation', 'waiting-folded', 'waiting-expanded', 'waiting-focus'];
for (const scene of ['integration', 'divider', 'pick', 'popout', 'popout-observers', 'floating', 'floating-task', 'floating-inputs:docked', 'floating-inputs:floating', ...['details:conversation', 'details:board', 'details:mixed', 'details:narrow', 'details:short'], ...['conversation', 'board'].flatMap(view => displayCases.map(name => `${view}:${name}`)), 'mobile:launch-three', 'mobile:completed', 'mobile:thinking-done', 'conversation:within-turn', 'conversation:tail-delivery', 'mobile:tail-delivery']) test(`real App background tasks: ${scene}`, { timeout: 60000 }, async () => {
  const withPopout = scene === 'popout' || scene === 'popout-observers';
  const sample = scene !== 'integration', mobile = scene.startsWith('mobile:'), floating = scene === 'floating' || scene === 'floating-task' || withPopout || scene.startsWith('floating-inputs:');
  const dir = mkdtempSync(path.join(tmpdir(), 'background-task-app-'));
  const output = process.env.BACKGROUND_TASK_SCREENSHOT_DIR;
  try {
    if (output) mkdirSync(output, { recursive: true });
    if (withPopout) writeFileSync(path.join(dir, 'popout-preload.cjs'), `const {contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('popoutFixture',{getBrowserPopoutState:()=>ipcRenderer.invoke('fixture:state'),recallBrowserPopout:()=>ipcRenderer.invoke('fixture:recall'),finishBrowserPopoutReturn:id=>ipcRenderer.invoke('fixture:returned',id),focusBrowserPopout:()=>ipcRenderer.invoke('fixture:focus'),onBrowserPopoutState:fn=>{const listener=(_event,value)=>fn(value);ipcRenderer.on('fixture:state',listener);return()=>ipcRenderer.removeListener('fixture:state',listener)},onBrowserPopoutReturn:fn=>{const listener=(_event,value)=>fn(value);ipcRenderer.on('fixture:return',listener);return()=>ipcRenderer.removeListener('fixture:return',listener)}});`);
    const fixture = `import {useState} from 'react';
const caseName=${JSON.stringify(scene.startsWith('details:') ? '' : scene.split(':')[1] || '')};
import {applyAgentEvent,reconcileHistory,replaceTurnSnapshot} from './messages.js';
const piTask={type:'background-task',agent:'two',sessionId:'s1',taskId:'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',runId:null,kind:'pi',subagentType:null,name:null,description:'运行界面测试',startedAt:'2026-11-06T10:00:00.000Z',summary:null,observedTimes:[]};
const piEvents=[{...piTask,action:'started',status:'running',ts:piTask.startedAt,endedAt:null,durationMs:null},{...piTask,action:'finished',status:'failed',outcome:'tests_failed',exitCode:1,failedTests:2,ts:'2026-11-06T10:01:08.000Z',endedAt:'2026-11-06T10:01:08.000Z',durationMs:68000}];
const tasks=[{taskId:'a',runId:'a1',kind:'agent',subagentType:'fork',description:'核对新建窗口的请求',status:'running',lastActivity:'正在读请求参数'},{taskId:'b',runId:'b1',kind:'agent',subagentType:'general-purpose',description:'梳理后台事件',status:'running',lastActivity:'正在查任务结束事件'},{...piEvents[0],lastActivity:null}];
if(${JSON.stringify(scene.startsWith('details:'))})tasks[0].description='核对后台任务标题'.repeat(${scene === 'details:short' ? 1 : 10});
const snap=items=>({type:'background-task',action:'snapshot',sessionId:'s1',updatedAt:'2026-11-01T00:00:00.000Z',tasks:items});
const event=(task,action)=>({...task,...(task.kind==='pi'?piEvents.find(item=>item.action===action):{}),type:'background-task',action,sessionId:'s1',ts:new Date().toISOString(),...(task.kind==='pi'?{}:{durationMs:action==='finished'?1200:null})});
const base={id:'one',state:'idle',messages:[],approvals:{},localSessionId:'local-1'};
const initial=tasks.reduce((room,task)=>applyAgentEvent(room,event(task,'started')),applyAgentEvent(base,snap(tasks)));
if(${JSON.stringify(scene === 'floating')})initial.messages.push({id:'browser-link',role:'assistant',name:'开发窗口',text:'[验收链接](https://fixture.invalid/next)',date:'2026-11-06T10:00:00.000Z',phase:'done'});
if(caseName){
  const reference={id:'reference',role:'assistant',name:'开发窗口',text:'普通正文',date:'2026-11-06T10:00:00.000Z',phase:'done'};
  let messages=[reference],waiting=[];
  if(caseName.startsWith('launch'))messages.push(...tasks.slice(0,caseName==='launch-one'?1:3).map((task,i)=>({id:'launch-'+i,backgroundTask:event(task,'started')})));
  else if(['completed','failed','stopped','unknown'].includes(caseName))messages.push({id:'return',backgroundTask:{...event(tasks[0],'finished'),status:caseName,description:'核对长标题在最窄界面是否完整换行_'+ 'abcdefghijklmnop'.repeat(8)}});
  else if(caseName==='within-turn'){
    const at=s=>new Date(Date.parse(reference.date)+s*1000).toISOString();
    messages.push({...reference,id:'turn',turn:{id:'turn',startedAt:at(10),durationMs:10000,items:[{type:'tool',id:'read',name:'Read',status:'done',startedAt:at(11)},{type:'tool',id:'write',name:'Write',status:'done',startedAt:at(13)}]}},
      {id:'start',date:at(12),backgroundTask:event(tasks[0],'started')},{id:'finish',date:at(14),backgroundTask:{...event(tasks[1],'finished'),status:'failed'}});
  }
  else if(caseName==='tail-delivery'){
    const at=s=>new Date(Date.parse(reference.date)+s*1000).toISOString();
    const tool={type:'tool',id:'read',name:'Read',status:'running',startedAt:at(11)};
    const live={version:1,id:'tail-turn',startedAt:at(10),durationMs:0,items:[tool]};
    const snapshot=replaceTurnSnapshot(base,live);
    const room=[{type:'delivery',delivery:'group',text:'群消息',ts:at(12)},
      {...event(tasks[1],'finished'),status:'failed',ts:at(13)}].reduce(applyAgentEvent,snapshot);
    Object.assign(initial,room);messages=room.messages;
    window.tailReply={...live,durationMs:4000,items:[{...tool,status:'done',durationMs:3000}]};
  }
  else if(caseName.startsWith('thinking'))messages.push({...reference,id:'thought',text:'',phase:caseName==='thinking-running'?'streaming':'done',traces:[{type:'thought',id:'thought-one',status:caseName==='thinking-running'?'running':'done',startedAt:new Date(Date.now()-7000).toISOString(),durationMs:7000,effort:'high',text:caseName==='thinking-empty'?'':'逐一核对输入和输出，保留真实状态。'}]});
  else if(caseName==='continuation')messages.push({...reference,id:'continued',text:'继续这一轮正文',timelineSegment:{continuation:true,final:true}});
  else waiting=tasks;
  initial.messages=messages;initial.backgroundTasks={sessionId:'s1',tasks:waiting};initial.disconnected=false;
}
const crew={noteKeep(){},noteKeepGroup(){},meetingUpdates:{connection:0,ids:{}},agents:{one:{displayName:'开发窗口',transport:'local',state:'idle',runner:'claude'},two:{displayName:'检查窗口',transport:'local',state:'idle',runner:'pi'}},workspaces:[{id:'desk',displayName:'工作区',windows:['one','two']}],avatars:{},group:[],orders:[],quotas:{},sessions:{},profile:{name:'Home',avatar:null},transport:'ready',notice:'',setNotice(){},saveProfileAvatar(){},saveProfileName(){},saveAvatar(){},saveName(){},refreshOrders(){}};
window.stopRequests=0;
window.taskOutput=id=>{const task=tasks.find(task=>task.taskId===id);return {...task,sessionId:'s1',text:task.kind==='agent'?null:'tests passed',steps:task.kind==='agent'?[{at:null,type:'prompt',text:${JSON.stringify(floating ? '先给结论和依据\n'.repeat(160) : '先给结论和依据')},tool:null},{at:null,type:'tool',text:'读取入口',tool:'Read'}]:null,truncated:false}};
export default function useFixture(){const [room,setRoom]=useState(initial);const [agents,setAgents]=useState(crew.agents);const [sideWindows,setSideWindows]=useState([]);window.removeWindow=id=>setAgents(current=>Object.fromEntries(Object.entries(current).filter(([key])=>key!==id)));window.collectWindow=id=>setSideWindows([{id,side:{collected:true}}]);const [piRoom,setPiRoom]=useState({...base,id:'two',backgroundTasks:{sessionId:'s1',tasks:[]}});window.patchPi=patch=>setPiRoom(room=>({...room,...patch}));window.piStart=()=>setPiRoom(room=>applyAgentEvent(applyAgentEvent(room,piEvents[0]),snap([piEvents[0]])));window.piFinish=()=>setPiRoom(room=>applyAgentEvent(applyAgentEvent(room,piEvents[1]),snap([])));window.piReload=()=>setPiRoom(room=>({...room,messages:reconcileHistory(piEvents.map(event=>({role:'system',ts:event.ts,content:event.action==='started'?'放出去':'交回来了',metadata:JSON.stringify(event)})),[], 'two')}));window.taskEvent=event=>setRoom(room=>applyAgentEvent(room,event));window.taskSnapshot=items=>window.taskEvent(snap(items));window.taskFinish=id=>window.taskEvent(event(tasks.find(task=>task.taskId===id),'finished'));window.taskItems=tasks;return {...crew,agents,sideWindows,abort:()=>{window.stopRequests++},agentsReady:true,projectsReady:true,approvalStream:'one',rooms:{one:room,two:piRoom},send:async(id,text)=>{window.transferred={id,text};setRoom(room=>({...room,messages:[...room.messages,{id:'user-message',role:'user',text,date:new Date().toISOString(),phase:'done'}]}));return true}};}`;
    const deviceClient = `import {createDeviceClient as create} from ${JSON.stringify(fileURLToPath(new URL('../src/deviceClient.js', import.meta.url)))};
export function createDeviceClient(source,id){const client=create(source,id);return {...client,fileService:{...client.fileService,file:async(_location,path)=>({name:path,type:'text',content:${floating ? `path.endsWith('.md')?${JSON.stringify('# 阅读段落\n\n正文。\n\n'.repeat(80))}:${JSON.stringify('阅读这一行\n'.repeat(180))}` : JSON.stringify('第一行\n第二行\n第三行')},size:30,returnedBytes:30})},api:async(route,...args)=>{if(route.includes('/abort')||route.includes('/stop'))window.stopRequests++;return route.includes('/background-tasks/')?window.taskOutput(decodeURIComponent(route.split('/').at(-2))):client.api(route,...args)}}}`;
    const mobileSource = localSourceModule.replaceAll("'local'", "'home'") + `const session={phase:'connected',revision:1};export const createWebDeviceSource=()=>({...deviceSource,offers:()=>[],session:()=>session,start(){},retry(){}});`;
    await build({ entryPoints: [fileURLToPath(new URL(mobile ? '../mobile/main.jsx' : '../src/main.jsx', import.meta.url))], bundle: true, splitting: true, format: 'esm', outdir: dir, entryNames: 'app', logLevel: 'silent', loader: { '.md': 'text' }, plugins: [viteFileUrl, { name: 'task-fixture', setup(builder) {
      builder.onResolve({ filter: /^\/assets\// }, args => ({ path: '.' + args.path, external: true }));
      for (const [filter, name, contents] of [[/^\.\/deviceSource\.js$/, 'devices', localSourceModule.replace("['login']", "['login','files-anywhere']") + (withPopout ? `devices.push({id:'remote',kind:'ssh',name:'验收远端',state:'ready',enabled:true,capabilities:['files-anywhere']});const localBridge=deviceSource.localBridge;deviceSource.localBridge=id=>id==='local'?localBridge():{};Object.assign(bridge,window.popoutFixture);` : '') + (floating ? `
window.browserProbe={captures:0,visible:false,destroyed:0,defer:false,fail:false,image:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6lm0AAAAASUVORK5CYII='};let listener;
const state=()=>({url:'https://fixture.invalid/reading',title:'Local fixture',canGoBack:false,loading:browserProbe.loading===true});
Object.assign(bridge,{navigateBrowser:async url=>{browserProbe.navigated=url;if(!browserProbe.holdNavigation)return;browserProbe.loading=true;listener?.(state());await new Promise(resolve=>{browserProbe.finishNavigation=()=>{browserProbe.holdNavigation=false;browserProbe.loading=false;listener?.(state());resolve()}})},getBrowserState:async()=>state(),onBrowserState:fn=>{listener=fn;return()=>{listener=null}},showBrowser:async()=>{browserProbe.visible=true;listener?.(state())},hideBrowser:async()=>{browserProbe.visible=false;listener?.(state())},setBrowserBounds:async bounds=>{browserProbe.bounds=bounds},goBackBrowser:async()=>{},reloadBrowser:async()=>{},stopBrowser:async()=>{},captureBrowserPreview:()=>{browserProbe.captures++;return browserProbe.defer?new Promise(resolve=>browserProbe.resolve=resolve):Promise.resolve(browserProbe.fail?{ok:false,error:{code:'capture_failed',message:'fixture'}}:{ok:true,value:browserProbe.image})}});` : '')], [/\/webDeviceSource\.js$/, 'web', mobileSource], [/^\.{1,2}\/(?:src\/)?deviceClient\.js$/, 'client', deviceClient], [/\/useCrew\.js$/, 'crew', fixture]]) {
        builder.onResolve({ filter }, () => ({ path: name, namespace: name }));
        builder.onLoad({ filter: /.*/, namespace: name }, () => ({ contents, loader: 'js', resolveDir: fileURLToPath(new URL('../src', import.meta.url)) }));
      }
    } }] });
    cpSync(fileURLToPath(new URL('../public/assets', import.meta.url)), path.join(dir, 'assets'), { recursive: true });
    const boot = 'window.initialStorage={local:localStorage.length,session:sessionStorage.length};import("./app.js");';
    writeFileSync(path.join(dir, 'boot.js'), scene === 'popout-observers' ? `(${trackPortalObservers})(window);${boot}` : boot);
    writeFileSync(path.join(dir, 'index.html'), '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'self\';script-src \'self\';style-src \'self\' \'unsafe-inline\';img-src \'self\' data:;connect-src \'none\';font-src \'self\'"><link rel="stylesheet" href="./app.css"><div id="root"></div><script type="module" src="./boot.js"></script>');
    writeFileSync(path.join(dir, 'driver.cjs'), `const {app,BrowserWindow,ipcMain}=require('electron');const fs=require('node:fs');const path=require('node:path');let w,popout;const popoutFixtureCalls={recalls:0,focuses:0};const consoleMessages=[];const root=${JSON.stringify(dir)},scene=${JSON.stringify(scene)};const home=path.join(root,'home'),user=path.join(root,'user');fs.mkdirSync(home);fs.mkdirSync(user);app.setPath('home',home);app.setPath('userData',user);if(app.getPath('home')!==home||app.getPath('userData')!==user)throw Error('unsafe paths');console.log('ISOLATED_PATHS '+JSON.stringify({home:app.getPath('home'),userData:app.getPath('userData')}));
const delay=ms=>new Promise(r=>setTimeout(r,ms));const js=s=>w.webContents.executeJavaScript(s);const act=async s=>{await js(s);await delay(120)};const check=async(label,s)=>{if(!await js(s))throw Error(label)};const shot=async name=>{await delay(100);if(${JSON.stringify(output || '')})fs.writeFileSync(${JSON.stringify(output || '')}+'/'+name+'.png',(await w.webContents.capturePage()).toPNG())};
app.whenReady().then(async()=>{try{const W=${mobile ? 390 : scene === 'pick' ? 960 : scene === 'divider' ? 1280 : scene === 'integration' || floating || scene.startsWith('details:') && scene !== 'details:narrow' ? 1400 : 1100},H=${mobile ? 844 : scene === 'pick' ? 600 : scene === 'divider' ? 745 : 900};w=new BrowserWindow({show:false,width:W,height:H,webPreferences:{contextIsolation:true,nodeIntegration:false,sandbox:true,backgroundThrottling:false,...(scene.startsWith('popout')?{preload:path.join(root,'popout-preload.cjs')}:{})}});w.setContentSize(W,H);${withPopout ? popoutFixtureSetup : ''}w.webContents.on('console-message',event=>consoleMessages.push({level:event.level,message:event.message}));await w.loadFile(path.join(root,'index.html'));for(let i=0;i<150&&!await js(${JSON.stringify(mobile ? '!!document.querySelector(".mobile-contact-card button")' : '!!document.querySelector("[data-window=one] .window-select")')});i++)await delay(20);
await check('storage empty before product loads','initialStorage.local===0&&initialStorage.session===0');
${openTaskRows}
${scene === 'divider' ? dividerDriver : scene === 'pick' ? pickDriver : scene === 'popout' ? popoutDriver : scene === 'popout-observers' ? observerPopoutDriver : scene.startsWith('floating-inputs:') ? inputLayoutDriver : scene === 'floating-task' ? taskGalleryDriver : scene === 'floating' ? floatingDriver : scene.startsWith('details:') ? detailDriver : sample ? appearanceDriver : `await act('document.querySelector("[data-window=one] .window-select").click()');await showTaskRows();await check('three starts form one tree, no old swarm','document.querySelectorAll(".background-task-action").length===1 && document.querySelector(".background-task-action-heading").textContent.includes("3 background agents launched") && document.querySelectorAll(".background-task-tree .background-task-row").length===3 && !document.querySelector(".subagent-panel")');await check('waiting defaults folded','document.querySelector(".background-task-waiting button").getAttribute("aria-expanded")==="false" && !document.querySelector(".background-task-list")');await shot('folded');
await act('document.querySelector(".background-task-waiting button").click()');await check('three active rows','document.querySelectorAll(".background-task-list li").length===3');await check('task rows align left as a tree','(()=>{const s=getComputedStyle(document.querySelector(".background-task-row"));return s.display==="grid"&&s.textAlign==="left"})()');await shot('expanded');
await act('window.openFileInSidePanel({deviceId:"local",location:"home",path:"note.txt"})');await act('document.querySelector(".background-task-list button").click()');await check('browser-area task and main chat coexist','document.querySelectorAll(".side-panel-task-tab").length===1 && document.querySelector(".side-panel .background-task-detail").textContent.includes("先给结论和依据") && !!document.querySelector(".background-task-compose textarea") && !!document.querySelector(".conversation-content") && !!document.querySelector(".composer textarea") && !document.querySelector(".background-task-tabs")');await shot('agent');
await act('(()=>{const n=document.querySelector(".background-task-compose textarea");Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(n,"请看失败路径");n.dispatchEvent(new Event("input",{bubbles:true}))})()');await act('document.querySelector(".background-task-compose").dispatchEvent(new Event("submit",{bubbles:true,cancelable:true}))');await check('transfer carries task id','window.transferred.id==="one"&&window.transferred.text.includes("任务 a")&&window.transferred.text.includes("请看失败路径")');
await check('original text in main conversation without switching back','document.querySelector(".conversation-content").textContent.includes("请看失败路径")');
await act('document.querySelectorAll(".background-task-list button")[2].click()');await check('command requirements go through main conversation','document.querySelectorAll(".side-panel-task-tab").length===2&&document.querySelector(".background-task-compose").textContent.includes("不会自动重跑")&&document.querySelector(".background-task-output").textContent.includes("tests passed")');await shot('background');
await act('document.querySelector(".side-panel-task-tab .close-button").click()');await check('closing tab does not stop tasks','document.querySelectorAll(".side-panel-task-tab").length===1&&window.stopRequests===0');await check('count unchanged by close','document.querySelector(".background-task-waiting").textContent.includes("3 in background")');
await act('taskFinish("a")');await check('finished before snapshot keeps member','document.querySelector(".background-task-waiting").textContent.includes("3 in background")');await act('taskSnapshot(taskItems.slice(1))');await check('snapshot removes member','document.querySelector(".background-task-waiting").textContent.includes("2 in background")');await shot('returned');
await act('document.querySelector("[data-window=two] .window-select").click()');await check('switch clears task tabs and waiting but keeps files','!document.querySelector(".side-panel-task-tab")&&!document.querySelector(".background-task-waiting")&&document.querySelector(".side-panel-file-tab>button").getAttribute("aria-label")==="note.txt"');await act('document.querySelector("[data-window=one] .window-select").click()');await check('return does not revive old task tabs','!document.querySelector(".side-panel-task-tab")');
await act('taskFinish("b");taskFinish(taskItems[2].taskId);taskSnapshot([])');await check('empty snapshot hides waiting','!document.querySelector(".background-task-waiting")');await shot('finished');
await act('document.querySelector("[aria-label=切换到终端]").click()');await check('terminal also groups starts but not returns','!!document.querySelector(".terminal-board")&&document.querySelectorAll(".background-task-action").length===4');await act('document.querySelector(".background-task-action button").click()');await check('terminal action opens same detail','!!document.querySelector(".background-task-detail")');
await check('returned task keeps its open label with ended state','document.querySelector(".background-task-detail header").textContent.includes("已结束")&&document.querySelectorAll(".side-panel-task-tab").length===1&&!!document.querySelector(".terminal-board")');
await act('taskItems[0]={...taskItems[0],runId:"a2",description:"叫回来的活"};taskEvent({...taskItems[0],type:"background-task",action:"started",sessionId:"s1",ts:new Date().toISOString()});taskSnapshot([taskItems[0]])');await check('open label follows recalled run and reloads matching output','document.querySelectorAll(".side-panel-task-tab").length===1&&document.querySelector(".side-panel-task-tab").textContent.includes("叫回来的活")&&document.querySelector(".background-task-detail header").textContent.includes("正在运行")&&document.querySelector(".background-task-output").textContent.includes("先给结论和依据")&&!document.querySelector(".background-task-detail [role=alert]")');
await act('taskItems[0].status="completed";taskFinish("a");taskSnapshot([])');await check('return while label open marks ended and retains output','document.querySelectorAll(".side-panel-task-tab").length===1&&document.querySelector(".background-task-detail header").textContent.includes("已结束")&&document.querySelector(".background-task-output").textContent.includes("先给结论和依据")');
await act('taskEvent({type:"session",localSessionId:"local-2",sessionId:"s2"})');await check('session closes task detail','!document.querySelector(".background-task-detail")&&!document.querySelector(".side-panel-task-tab")');
await act('document.querySelector("[data-window=two] .window-select").click();piStart()');await showTaskRows();await check('Pi SSE start is an actionable background row','document.querySelectorAll(".background-task-action").length===1&&document.querySelector(".background-task-action .background-task-kind").textContent==="background"&&document.querySelector(".background-task-action").textContent.includes("运行界面测试")');
await showTaskRows();await act('document.querySelector(".background-task-action button").click()');await check('Pi start opens its null-run task output','document.querySelectorAll(".side-panel-task-tab").length===1&&document.querySelector(".background-task-detail header").textContent.includes("运行界面测试")&&document.querySelector(".background-task-output").textContent.includes("tests passed")&&!document.querySelector(".background-task-detail [role=alert]")');await act('piFinish();piFinish()');await showTaskRows();await check('Pi duplicate finish keeps two actions and the classified label without duration','document.querySelectorAll(".background-task-action").length===2&&document.querySelectorAll(".background-task-action")[1].textContent.includes("运行界面测试 跑完了，2 条测试没过")&&!document.querySelectorAll(".background-task-action")[1].textContent.includes("1m 08s")&&!document.querySelector(".background-task-waiting")');
await act('piReload();piReload()');await showTaskRows();await check('Pi history keeps both interactive background actions and their classified label','document.querySelectorAll(".background-task-action").length===2&&[...document.querySelectorAll(".background-task-action .background-task-kind")].every(n=>n.textContent==="background")&&document.querySelectorAll(".background-task-action")[1].textContent.includes("运行界面测试 跑完了，2 条测试没过")&&!document.querySelectorAll(".background-task-action")[1].textContent.includes("1m 08s")');await showTaskRows();await act('document.querySelectorAll(".background-task-action")[1].querySelector("button").click()');await check('Pi historical finish opens the same ended task tab','document.querySelectorAll(".side-panel-task-tab").length===1&&document.querySelector(".background-task-detail header").textContent.includes("已结束")&&document.querySelector(".background-task-output").textContent.includes("tests passed")');await shot('pi-history-output');
await act('window.patchPi({disconnected:true})');await check('owner disconnect disables supplement','document.querySelector(".background-task-compose textarea").disabled&&document.querySelector(".background-task-detail").textContent.includes("暂时拿不到最新状态")');await act('window.patchPi({disconnected:false});window.collectWindow("two")');await check('collected owner cannot supplement','document.querySelector(".background-task-compose textarea").disabled');await act('window.removeWindow("two")');await check('removed owner closes task but keeps file','!document.querySelector(".side-panel-task-tab")&&!document.querySelector(".background-task-detail")&&!!document.querySelector(".side-panel-file-tab")&&window.stopRequests===0');
`}
await check('no document horizontal overflow','document.documentElement.scrollWidth<=innerWidth');if(consoleMessages.some(event=>event.level==='error'||event.level===3))throw Error('renderer console error: '+JSON.stringify(consoleMessages));fs.writeFileSync(path.join(root,'result.json'),JSON.stringify({pass:true}));
}catch(e){fs.writeFileSync(path.join(root,'result.json'),JSON.stringify({pass:false,error:e.stack,consoleMessages,body:w?await js('document.body.innerText').catch(()=>null):null}));}finally{app.quit()}});`);
    const before = path.join(dir, 'preferences-before.plist'), after = path.join(dir, 'preferences-after.plist');
    const preferenceGuard = withPopout && process.platform === 'darwin';
    if (preferenceGuard) assert.equal(spawnSync('/usr/bin/defaults', ['export', 'com.github.Electron', before]).status, 0);
    const result = spawnSync(testElectron(), [path.join(dir, 'driver.cjs')], { encoding: 'utf8', timeout: 45000 });
    if (preferenceGuard) {
      assert.equal(spawnSync('/usr/bin/defaults', ['export', 'com.github.Electron', after]).status, 0);
      const compared = spawnSync('/usr/bin/python3', ['-c', "import plistlib,sys\na=plistlib.load(open(sys.argv[1],'rb')); b=plistlib.load(open(sys.argv[2],'rb')); keys=[k for k in set(a)|set(b) if a.get(k)!=b.get(k)]; allowed={'AppleTextDirection','NSForceRightToLeftWritingDirection','NSTreatUnknownArgumentsAsOpen','SKPurchaseIntentUpdatesLastChecked'}; print('PREFERENCE_CHANGED_KEYS',sorted(keys)); assert set(keys)<=allowed", before, after], { encoding: 'utf8' });
      console.log(compared.stdout); assert.equal(compared.status, 0, compared.stderr);
    }
    assert.equal(result.error, undefined, String(result.error) + result.stderr);
    assert.equal(result.status, 0, result.stderr);
    console.log(result.stdout);
    const report = JSON.parse(readFileSync(path.join(dir, 'result.json'), 'utf8'));
    assert.equal(report.pass, true, JSON.stringify(report));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
