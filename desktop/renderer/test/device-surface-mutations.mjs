import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, symlinkSync, realpathSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { copyNativeButtonLedgers } from './native-button-fixture.mjs';
const repo=fileURLToPath(new URL('../../..',import.meta.url)),output=process.argv[2];
if(!path.isAbsolute(output||''))throw Error('Pass an absolute mutation evidence directory');
mkdirSync(output,{recursive:true});const root=mkdtempSync(path.join(tmpdir(),'device-surface-mutations-'));
for(const name of ['desktop','kit','home','claude','tmp'])mkdirSync(path.join(root,name));
cpSync(path.join(repo,'desktop/renderer'),path.join(root,'desktop/renderer'),{recursive:true,filter:file=>!['dist','dist-mobile'].includes(path.basename(file))});
copyNativeButtonLedgers(root);
cpSync(path.join(repo,'kit/launch-options.mjs'),path.join(root,'kit/launch-options.mjs'));
const links=['desktop/node_modules','node_modules'];for(const name of links)symlinkSync(realpathSync(path.join(repo,name)),path.join(root,name));
const replace=(text,old,next)=>{assert.equal(text.split(old).length,2,'Unique mutation anchor: '+old);return text.replace(old,next);};
const cases=[
  {name:'unchanged-control',tests:['device-surface-contract','device-surface-identity','device-surface-renderer'],expected:/fail 0/,pass:true},
  {name:'device-literal-color',file:'src/device-page.css',change:t=>t+'\n.device-note{color:#123456}',tests:['theme-contract'],expected:/device-page\.css:\d+.*color:#123456/},
  {name:'phone-literal-font',file:'src/phone-page.css',change:t=>t+'\n.phone-page{font-size:10px}',tests:['theme-contract'],expected:/phone-page\.css:\d+.*font-size:10px/},
  {name:'service-empty-literal-background',file:'src/resident-services.css',change:t=>t+'\n.resident-services > .ui-state-empty{background:#123456}',tests:['theme-contract'],expected:/resident-services\.css:\d+.*background:#123456/},
  {name:'mobile-logs-literal-font',file:'mobile/mobile-dashboard.css',change:t=>t+'\n.mobile-shell .device-log-rows{font-size:9px}',tests:['theme-contract'],expected:/mobile-dashboard\.css:\d+.*font-size:9px/},
  {name:'qr-literal-background',file:'src/phone-page.css',change:t=>replace(t,'background:var(--qr-scan-background)','background:#fff'),tests:['theme-contract'],expected:/phone-page\.css:\d+.*\.phone-qr.*background:#fff/},
  {name:'broken-theme-selector',file:'test/theme-contract.mjs',change:t=>replace(t,"selector: '.home-avatar', property: 'font'","selector: '.home-avatar-missing', property: 'font'"),tests:['theme-contract'],expected:/名单读坏.*home-avatar-missing/},
  {name:'broken-control-scope',file:'test/control-scope.mjs',change:t=>replace(t,"start: '<div className=\"device-backend-actions\">'","start: '<div className=\"device-backend-actions-missing\">'"),tests:['controls-migration'],expected:/名单读坏.*device-backend-actions-missing/},
  ...[['backend','src/DevicePage.jsx','<div className="device-backend-actions">'],['keys','src/DeviceKeys.jsx','<span className="device-keys-actions">'],['services','src/ResidentServices.jsx','<div className="resident-service-actions">'],['phone','src/PhonePage.jsx','<section className="phone-page" aria-label="手机管理">']].map(([name,file,anchor])=>({name:name+'-native-button',file,change:t=>replace(t,anchor,anchor+'<button>变异按钮</button>'),tests:['controls-migration'],expected:new RegExp(file.replaceAll('.', '\\.')+':\\d+.*原生 button')})),
  {name:'logs-native-select',file:'src/DeviceLogs.jsx',change:t=>replace(t,'<div className="device-log-filters">','<div className="device-log-filters"><select />'),tests:['controls-migration'],expected:/DeviceLogs\.jsx 已迁移范围出现原生 select/},
  {name:'logs-search-not-field',file:'src/DeviceLogs.jsx',change:t=>replace(t,'<Field type="search"','<input type="search"'),tests:['device-surface-contract'],expected:/device log search is Field/},
  {name:'agents-ignore-presentation',file:'src/deviceStatus.js',change:t=>replace(t,'presentation: sideWindowPresentation(sideWindows, { id, name })','presentation: { name: agent.displayName, thread: undefined }'),tests:['device-surface-identity'],expected:/device side identity desktop matched/},
  {name:'desktop-drops-roster',file:'src/main.jsx',change:t=>replace(t,'<Inspector api={api} client={client} rooms={crew.rooms} workspaces={crew.workspaces} sideWindows={crew.sideWindows}','<Inspector api={api} client={client} rooms={crew.rooms} workspaces={crew.workspaces}'),tests:['device-surface-identity'],expected:/desktop Inspector receives mouse roster/},
  {name:'mobile-drops-roster',file:'mobile/MobileDashboard.jsx',change:t=>replace(t,' sideWindows={crew.sideWindows}',''),tests:['device-surface-identity'],expected:/mobile DevicePage receives mouse roster/},
  {name:'remove-small-role',file:'src/device-page.css',change:t=>replace(t,'.device-keys-name small{font-size:var(--font-aux);','.device-keys-name small{'),tests:['device-surface-renderer'],expected:/device-keys-name small actual font .* < 12px/},
  {name:'empty-state-unreadable',file:'src/resident-services.css',change:t=>t+'\n.resident-services > .ui-state-empty{color:var(--surface)}',tests:['device-surface-renderer'],expected:/services-empty.*contrast 1/},
  {name:'log-time-overflow',file:'src/device-page.css',change:t=>replace(t,'grid-template-columns:8ch minmax(0,85px)','grid-template-columns:1px minmax(0,85px)'),tests:['device-surface-renderer'],expected:/text exceeds own box: 00:00:11/},
  {name:'heading-color-guard',file:'src/device-page.css',change:t=>t+'\n.device-section h2:where(:not(.ui-dialog h2)){color:#123456}',tests:['remaining-dialog'],expected:/retained device page headings keep wording and size; 小机 moved to Console/},
  {name:'usage-negative-control',file:'src/device-page.css',change:t=>t+'\n.usage-summary{color:var(--ink-accent)}',tests:['theme-contract'],expected:/fail 0/,pass:true},
  {name:'inline-link-negative-control',file:'src/ResidentServices.jsx',change:t=>replace(t,'{notice.text}{notice.recheck','{notice.text}<button className="device-link">行内负对照</button>{notice.recheck'),tests:['controls-migration'],expected:/ResidentServices\.jsx:\d+.*原生 button/},
];
const results=[];
try{for(const item of cases){
  const file=item.file&&path.join(root,'desktop/renderer',item.file),original=file&&readFileSync(file,'utf8');if(file)writeFileSync(file,item.change(original));
  try{
    const args=['-i',`HOME=${path.join(root,'home')}`,`CLAUDE_CONFIG_DIR=${path.join(root,'claude')}`,'PATH=/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin',`TMPDIR=${path.join(root,'tmp')}`,'LANG=en_US.UTF-8',process.execPath,'--test',...item.tests.map(n=>`desktop/renderer/test/${n}.test.mjs`)];
    const run=spawnSync('/usr/bin/env',args,{cwd:root,encoding:'utf8',timeout:300000,maxBuffer:4*1024*1024});
    const log=(run.stdout||'')+(run.stderr||'');writeFileSync(path.join(output,item.name+'.log'),log);
    const matched=!run.error&&run.status===(item.pass?0:1)&&item.expected.test(item.pass?log:log.slice(log.indexOf('✖ failing tests:')));
    results.push({name:item.name,file:item.file,status:run.status,matched,expected:item.expected.source,command:'/usr/bin/env '+args.join(' ')});
    console.log(item.name+': '+(matched?item.pass?'control passed':'expected assertion rejected mutation':'UNEXPECTED RESULT'));
    if(!matched)throw Error('Mutation did not hit expected assertion: '+item.name);
  }finally{if(file){writeFileSync(file,original);assert.equal(readFileSync(file,'utf8'),original);}writeFileSync(path.join(output,'results.json'),JSON.stringify({root,results},null,2));}
}}finally{for(const name of links)unlinkSync(path.join(root,name));}
console.log(`All ${cases.filter(c=>!c.pass).length} real-file mutations rejected; ${cases.filter(c=>c.pass).length} controls passed. Working tree untouched.`);
