import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderDeviceSurfaces } from './device-surface-samples.mjs';
const repo=fileURLToPath(new URL('../../../',import.meta.url));
test('device surface true App fixtures keep readable type, contrast, full names and narrow layout', {timeout:280000},async t=>{
  const output=mkdtempSync(path.join(tmpdir(),'device-surface-checks-'));t.after(()=>rmSync(output,{recursive:true,force:true}));
  const report=await renderDeviceSurfaces(repo,output,'after',false);t.after(()=>rmSync(report.scene,{recursive:true,force:true}));
  assert.equal(report.storage.length,43);assert.ok(report.storage.every(s=>s.removed));
  for(const [context,selectors] of [
    ['desktop-1100-device-connected.device-backend',['.resident-service-name small']],['desktop-1100-device-connected.device-keys',['.device-keys-name small']],['desktop-1100-device-connected.device-log-section',['.device-log-rows']],
    ['desktop-1100-phone-paired',['.phone-secondary']],['desktop-1100-telegram-disconnected',['.telegram-form label']],
    ['mobile-390-device-connected',['.mobile-agent-controls']],['mobile-390-logs',['.device-log-rows']],
  ]){
    const sample=report.samples.find(s=>s.context===context);assert.ok(sample,context);
    for(const selector of selectors)assert.ok(sample.fonts.some(f=>f.selector===selector),context+' missing measured '+selector);
  }
  for(const context of ['mobile-390-device-collected','mobile-390-terminal','desktop-1100-terminal'])assert.ok(report.samples.some(sample=>sample.context===context),context);
  for(const platform of ['desktop-1440','mobile-390'])for(const kind of ['resources-enough','resources-low','resources-unreadable']){
    const sample=report.samples.find(s=>s.context===`${platform}-${kind}`);assert.ok(sample,`${platform}-${kind}`);
    assert.ok(sample.resources.includes('这台设备'));assert.ok(sample.contrasts.some(c=>c.role==='resources'));
  }
  for(const kind of ['services-empty','empty-agents','logs-empty','offline']){
    const sample=report.samples.find(s=>s.context.startsWith('desktop-1100-')&&s.kind===kind);assert.ok(sample.contrasts.length>0,kind+' actual empty-state contrast');
  }
});
