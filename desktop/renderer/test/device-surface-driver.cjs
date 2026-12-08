const { app, BrowserWindow, session } = require('electron');
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const measure=require('./device-surface-measurement.cjs'),contrast=require('./rendered-contrast.cjs'),check=require('./device-surface-checks.cjs');
module.exports=async function({scene,output,label,screenshots,liveResources}){
  const home=path.join(scene,'native-home'),userData=path.join(scene,'user-data');fs.mkdirSync(home);fs.mkdirSync(userData);app.setPath('home',home);app.setPath('userData',userData);
  const paths={home:app.getPath('home'),userData:app.getPath('userData')};assert.equal(paths.home,home);assert.equal(paths.userData,userData);console.log(JSON.stringify({paths}));
  const targetTabs={'.device-backend':'overview','.resident-services':'overview','.device-keys':'login','.device-log-section':'logs','.device-usage':'usage'};
  const report={label,paths,samples:[],console:[],storage:[]},delay=ms=>new Promise(r=>setTimeout(r,ms));
  app.on('window-all-closed',()=>{});await app.whenReady();const partitions=path.join(userData,'Partitions');fs.mkdirSync(partitions);let win;
  try{
    for(const width of [1440,1100,390])for(const kind of [...(width===390?['device-connected','device-collected','terminal','logs']:['device-connected','usage','backend-down','offline','services-empty','services-error','services-registry','services-unconfirmed','empty-agents','logs-empty','keys-error','phone-enable','phone-code','phone-paired','telegram-disconnected','telegram-connected']),...(width===1100?['terminal']:['resources-enough','resources-low','resources-unreadable',...(liveResources?['resources-live']:[])])]){
      const mobile=width===390,platform=mobile?'mobile':'desktop',height=mobile?844:1120,context=`${platform}-${width}-${kind}`;
      const storage=path.join(partitions,'storage-'+context);fs.mkdirSync(storage);
      assert.equal(fs.readdirSync(storage).length,0,'fresh scene storage before loading');
      report.storage.push({context,path:storage});
      const browserSession=session.fromPartition('persist:'+path.basename(storage));
      assert.equal(browserSession.getStoragePath(),storage);
      win=new BrowserWindow({show:false,width,height,webPreferences:{session:browserSession,contextIsolation:true,nodeIntegration:false,sandbox:true,backgroundThrottling:false}});win.setContentSize(width,height);
      win.webContents.on('console-message',event=>report.console.push({context,level:event.level,message:event.message}));
      const js=code=>win.webContents.executeJavaScript(code,true);
      const wait=async condition=>{for(let i=0;i<200;i++){if(await js(condition))return;await delay(25);}throw Error(context+' not ready: '+condition+' '+await js('document.body.innerText'));};
      const settled=async()=>{await wait('!document.querySelector(".mnav-under")');await delay(40);};
      const click=async selector=>{await wait(`!!document.querySelector(${JSON.stringify(selector)})`);await js(`document.querySelector(${JSON.stringify(selector)}).click()`);await delay(30);await settled();};
      const deviceTab=async tab=>click(`.desktop:not([hidden]) .device-tabs [id$="-device-tab-${tab}"]`);
      const textClick=async(selector,text)=>{await wait(`!![...document.querySelectorAll(${JSON.stringify(selector)})].find(n=>n.textContent===${JSON.stringify(text)})`);await js(`[...document.querySelectorAll(${JSON.stringify(selector)})].find(n=>n.textContent===${JSON.stringify(text)}).click()`);await delay(30);await settled();};
      await win.loadFile(path.join(scene,platform,'index.html'),{query:{case:kind}});
      win.webContents.debugger.attach('1.3');await win.webContents.debugger.sendCommand('Accessibility.enable');
      await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled',{enabled:true});
      assert.equal(await js('deviceSurfaceFixture.initialStorage'),0,'new scene starts without local storage');
      if(kind==='terminal'){
        await click(mobile?'button.mobile-window[data-window=sample]':'[data-sidebar-device=local] [data-window=sample] .window-select');
        if(mobile){await click('[aria-label="窗口菜单"]');await textClick('[role="menuitem"]','终端看板');}else await click('[aria-label="切换到终端"]');
      }
      else if(mobile){await click('[aria-label="Dashboard"]');await textClick('.mobile-dashboard-links button',kind==='logs'?'日志':label==='before'?'设备 · 小机状态':'设备·状态');}
      else{
        if(kind!=='empty-agents')await click('[data-sidebar-device=local] [data-window=primary] .window-select');
        await click('.desktop:not([hidden]) .inspector-toggle');
        if(kind.startsWith('telegram'))await click('.desktop:not([hidden]) [aria-label="配对手机"]');
        else{
          if (['backend-down','offline'].includes(kind)) await click('[data-sidebar-device=remote] .sidebar-device-name');
          else { await click('.desktop:not([hidden]) .connection-trigger'); await click('[data-connection-device=local] .connection-device-name'); await js('document.querySelector(".desktop:not([hidden]) .device-page").scrollTop=0'); await deviceTab({usage:'usage','keys-error':'login','logs-empty':'logs'}[kind]||'overview'); }
          if(kind.startsWith('phone')){await click('.desktop:not([hidden]) [aria-label="返回"]');await textClick('.desktop:not([hidden]) .dashboard-card h2',label==='before'?'手机':'手机配对');if(label!=='before')await click('.desktop:not([hidden]) .phone-device-list button');}
        }
      }
      if(!mobile&&await js('document.querySelector(".desktop:not([hidden]) .inspector-toggle")?.getAttribute("aria-expanded")==="false"'))await click('.desktop:not([hidden]) .inspector-toggle');
      const root=mobile?'.mnav-page:not(.mnav-under) ':'.desktop:not([hidden]) ';
      if(!mobile&&!kind.startsWith('phone')&&!kind.startsWith('telegram')&&kind!=='terminal')await textClick(root+'.right-inspector [role=tab]','Console');
      if(kind==='phone-code'){await wait('!!document.querySelector(".phone-actions button:not(:disabled)")');await textClick('.phone-actions button','生成配对二维码');await wait('!!document.querySelector(".phone-qr")');}
      else if(kind.startsWith('phone'))await wait('!document.querySelector(".phone-page")?.textContent.includes("正在读取配过")');
      else if(kind==='telegram-connected')await wait('!!document.querySelector(".telegram-connected")');
      else if(kind.startsWith('telegram'))await wait('!!document.querySelector(".telegram-form")');
      else if(['backend-down','offline'].includes(kind))await wait(`!!document.querySelector(${JSON.stringify(root+'.device-note')})`);
      else if(kind==='services-error')await wait('!!document.querySelector(".resident-services > [role=alert] button")');
      else if(kind==='services-registry')await wait('!!document.querySelector(".resident-services > [role=alert] strong")');
      else if(kind==='services-empty')await wait('!!document.querySelector(".resident-services > [role=status].ui-state-empty")');
      else if(kind==='keys-error')await wait('!!document.querySelector(".device-keys .device-link")');
      else if(kind==='empty-agents')await wait('document.body.innerText.includes("还没有小机")');
      else if(kind==='logs-empty')await wait('document.body.innerText.includes("没有符合条件的日志")');
      else await wait(`!!document.querySelector(${JSON.stringify(root+(kind==='terminal'?'.board-composer':kind==='logs'?'.device-log-row':mobile?'.device-agent-status':'.console-agent'))})`);
      if(!mobile&&kind==='device-connected'){await click('.resident-service-actions button:first-child');await wait('!!document.querySelector(".resident-service-log-box")');}
      if(kind==='services-unconfirmed'){await click('.resident-service-actions button:last-child');await textClick('.resident-service-dialog footer button','确认重启');await wait('!!document.querySelector(".resident-services > [role=alert]")');}
      if(kind==='usage'){await js('document.querySelector(".device-usage").scrollIntoView()');await wait('!!document.querySelector(".usage-table")');await textClick('.usage-tabs button','API');await wait('!!document.querySelector(".usage-summary")');}
      if(kind.startsWith('resources-'))await wait(`!!document.querySelector(${JSON.stringify(root+'.device-resource-list')})`);
      const targets=kind.startsWith('resources-')?[null]:['device-connected','device-collected'].includes(kind)&&mobile?[null,'.mobile-agent-cards']:kind==='device-connected'&&!mobile?['.device-backend','.resident-services','.device-keys','.inspector-console','.device-log-section']:kind==='usage'?['.device-usage']:kind.startsWith('services')?['.resident-services']:kind==='keys-error'?['.device-keys']:kind==='logs-empty'?['.device-log-section']:[null];
      for(const target of targets){
        if(!mobile&&targetTabs[target])await deviceTab(targetTabs[target]);
        if(target)await js(`document.querySelector(${JSON.stringify(root+target)}).scrollIntoView({block:'start'})`);
        await js('document.fonts.ready');await js('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
        const item=await js('('+measure.toString()+')()');item.context=context+(target?target:'');item.kind=kind;item.names=await js('deviceSurfaceFixture.names');
        const selectors=[['notes',root+'.device-note:not(.device-usage *)'],['keys',root+'.device-keys-name small, '+root+'.device-keys-credential, '+root+'.device-keys-model, '+root+'.device-keys-windows'],['service',root+'.resident-services-heading p, '+root+'.resident-service-name small, '+root+'.resident-service-status small, '+root+'.resident-services-foot, '+root+'.resident-services > [role=status].ui-state-empty, '+root+'.resident-services [role=alert]'],['logs',root+'.device-log-row, '+root+'.device-log-row time, '+root+'.device-log-who'],['links',root+'.device-link:not(:disabled)'],['phone',root+'.phone-secondary, '+root+'.phone-table th'],['telegram',root+'.telegram-link, '+root+'.telegram-form label, '+root+'.telegram-connected p']];
        item.contrasts=await js('('+contrast.toString()+')('+JSON.stringify(selectors)+')');
        if(kind.startsWith('resources-')){
          item.resources=await js(`document.querySelector(${JSON.stringify(root+'.device-resources')}).innerText`);
          if(kind==='resources-enough')assert.match(item.resources,/86 GB（共 926 GB）/);
          if(kind==='resources-low'){assert.match(item.resources,/快满了/);assert.match(item.resources,/不够了/);}
          if(kind==='resources-unreadable')assert.equal((item.resources.match(/读不到/g)||[]).length,2);
          if(kind==='resources-live'){
            const format=bytes=>{const n=bytes/1024**3;return (n<10?n.toFixed(1):Math.round(n))+' GB';};
            for(const [key,field] of [['disk','freeBytes'],['memory','availableBytes']])assert.ok(item.resources.includes(liveResources[key]?format(liveResources[key][field]):'读不到'));
            item.resourceReply=liveResources;
          }
          item.contrasts.push(...await js('('+contrast.toString()+')('+JSON.stringify([['resources',root+'.device-resource-list dt, '+root+'.device-resource-list dd, '+root+'.device-resource-warning']])+')'));
          assert.equal(await js(`document.querySelector(${JSON.stringify(root+'.device-resources')}).scrollWidth>document.querySelector(${JSON.stringify(root+'.device-resources')}).clientWidth`),false,'resource block fits viewport');
        }
        const ax=await win.webContents.debugger.sendCommand('Accessibility.getFullAXTree');item.ax=ax.nodes.filter(n=>!n.ignored).map(n=>({role:n.role?.value,name:n.name?.value}));
        assert.deepEqual(item.viewport,{width,height});
        item.file=`${label}-${context}${target?'-'+target.slice(1):''}.png`;
        if(screenshots)fs.writeFileSync(path.join(output,item.file),(await win.webContents.capturePage()).toPNG());
        report.samples.push(item);
        if(label==='after')check(item);
      }
      console.log(context);win.destroy();win=null;await browserSession.clearStorageData();await browserSession.closeAllConnections();
    }
    assert.deepEqual(report.console.filter(n=>n.level==='error'),[],'real Console has no errors');
  }catch(error){report.error=error.stack;console.error(error);}
  finally{win?.destroy();fs.writeFileSync(path.join(output,`${label}-computed.json`),JSON.stringify(report,null,2));app.exit(report.error?1:0);}
};
