import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { migratedStyles, checkStyles, cssRules } from './theme-contract.mjs';
import { checkControlScopes } from './control-scope.mjs';
const read=file=>readFileSync(new URL('../'+file,import.meta.url),'utf8');
test('device surface migration keeps one theme and one controls list',()=>{
  assert.deepEqual(checkStyles(migratedStyles),[]);assert.deepEqual(checkControlScopes(),[]);
});
test('device log search is Field while checkboxes stay native',()=>{
  const source=read('src/DeviceLogs.jsx');
  assert.match(source,/<Field\s+type="search"[^>]+aria-label="搜索日志"/);
  assert.match(source,/<Field\s+as="select"/);
  assert.equal([...source.matchAll(/<input\s+type="checkbox"/g)].length,2);
  assert.doesNotMatch(source,/board-filter|board-search/);
});
test('removed device surface native control appearances do not return',()=>{
  for(const file of ['src/device-page.css','src/resident-services.css','src/phone-page.css','src/telegram-pairing.css','mobile/mobile-dashboard.css']){
    const selectors=cssRules(read(file)).flatMap(rule=>rule.selectors);
    assert.deepEqual(selectors.filter(s=>/\.device-(?:backend-actions|actions|keys-actions)\s+(?:>|\s)*button|\.resident-services button:not\(\.ui-button\)|\.resident-service-log-tabs button\[aria-pressed=true\]|\.phone-page button:not\(\.ui-button\)|\.phone-primary|\.phone-pairing-details input|\.telegram-form input/.test(s)),[],file);
  }
  assert.match(read('src/device-page.css'),/\.device-section h2:where\(:not\(\.ui-dialog h2\)\)/);
  assert.match(read('src/ResidentServices.jsx'),/<span className="resident-service-spinner"/);
  assert.doesNotMatch(read('src/ResidentServices.jsx'),/<Button[^>]+\bbusy[=\s>]/);
});
test('whole-file theme registration rejects new usage literals while sentence links stay outside control scopes',()=>{
  const issues=checkStyles(migratedStyles,file=>read(file)+(file==='src/device-page.css'?'\n.usage-summary{color:#123456}':''));
  assert.deepEqual(issues,[`src/device-page.css:${read('src/device-page.css').split('\n').length+1} .usage-summary color:#123456`]);
  assert.deepEqual(checkControlScopes(undefined,undefined,file=>read(file).replace('className="device-link"','className="device-link" data-negative-control="native"')),[]);
  assert.ok(!migratedStyles.find(e=>e.file==='src/device-page.css').mobileEntry);
  assert.ok(!migratedStyles.find(e=>e.file==='src/resident-services.css').mobileEntry);
});
test('phone QR gets its scan background from its own theme role, not the shared surface',()=>{
  const qr=cssRules(read('src/phone-page.css')).filter(rule=>rule.selectors.includes('.phone-qr'));
  const backgrounds=qr.flatMap(rule=>rule.declarations.filter(declaration=>declaration.property==='background'));
  assert.deepEqual(backgrounds.map(declaration=>declaration.value),['var(--qr-scan-background)']);
  const roots=cssRules(read('src/theme.css')).filter(rule=>rule.selectors.includes(':root'));
  const scanBackgrounds=roots.flatMap(rule=>rule.declarations.filter(declaration=>declaration.property==='--qr-scan-background'));
  assert.equal(scanBackgrounds.length,1);
  assert.doesNotMatch(scanBackgrounds[0].value,/\bvar\(/);
});
