import { sidebarSampleData } from './sidebar-sample-data.mjs';

export function memorySampleEntries() {
  const base = { workspaceId: 'companion', happenedAt: '2026-11-01 晨', type: null, createdAt: '2026-11-02T02:30:00Z', updatedAt: '2026-11-16T06:00:00Z', quote: '下次一起去海边看日出', quoteChecked: true, source: 'hand', status: 'current', reviewReason: null, triggers: ['日出', '海边'], aliases: ['那一次天还没亮就出门'], antiTriggers: ['海鲜'] };
  return [
    { ...base, id: 'sample-one', title: '天还没亮就出门了', focus: '一起看海', content: '她说，下次一起去海边看日出。凌晨的路很安静，我们带着热茶，等天一点点亮起来。\n这是一条合成的记忆样张，不是任何人的真实经历。' },
    { ...base, id: 'sample-review', title: '窗边的那盆薄荷', focus: '照顾植物', content: '她把新种的薄荷放在窗边，约好周末一起换一个大一点的花盆。这段内容仅用来查看待审条目的样子。', quote: null, quoteChecked: false, source: 'import', status: 'review', reviewReason: 'not_callable', triggers: [], aliases: ['喜欢'], antiTriggers: [] },
    { ...base, id: 'sample-similar', title: '又提起那天的海', focus: '海边', content: '这是另一份合成样张：同一件事从不同的记忆库导入后，先让她看看是不是重复的。', source: 'import', quoteChecked: false, status: 'review', reviewReason: 'similar:sample-one' },
    { ...base, id: 'sample-long', title: null, focus: '随手记下', content: '没有标题的条目会从正文开头取一小段。很长的文字也会自然折行，不把卡片撑出窗口。'.repeat(6), triggers: ['花盆'], aliases: [], antiTriggers: [] },
  ];
}

export function memoryPageSamples() {
  const [base] = memorySampleEntries();
  return Array.from({ length: 120 }, (_, index) => {
    const id = index + 1;
    return { ...base, id, title: id === 72 ? '雨后去山上' : `合成记忆 ${id}`,
      content: id === 72 ? '唯一的连线目标：山顶的灯。' : '这里是分页样张，不是真实经历。',
      triggers: id === 72 ? ['松针'] : base.triggers, status: id % 3 === 0 ? 'review' : 'current', links: id === 1 ? [{ to: 72, label: null, why: '同一个周末。' }] : [] };
  });
}

export function memorySampleCrew() {
  const data = sidebarSampleData();
  data.agents = { sample: { ...data.agents.sample, displayName: '样张小机', compactKind: 'companion' } };
  data.rooms = { sample: { ...data.rooms.sample, approvals: {} } };
  data.profile = { name: '界面样张', avatar: './assets/dashboard-mascot.png' }; data.sidebarProfile = data.profile;
  data.workspaces = [{ id: 'companion', displayName: '陪伴', windows: ['sample'], workDir: '/sample' }, { id: 'desk', displayName: '另一个工作区', windows: [] }];
  data.sideWindows = []; data.sideWindowWorkspaces = []; data.meetingRequests = []; data.orders = [];
  for (const name of ['setNotice', 'saveSidebarAvatar', 'saveSidebarName', 'refreshOrders', 'refreshCrew']) data[name] = () => {};
  return data;
}

export function memoryImportSampleResult(worldbook) {
  return { results: [
    { index: 0, content: '合成清单：我们约好下次一起去看夏天的银河。', title: '一起看银河', triggers: ['银河'], result: 'inserted', status: 'current', reviewReason: null, code: null, detail: null, id: 1 },
    { index: 1, content: '合成清单：窗边的薄荷长高了，周末要换一个花盆。', title: null, triggers: [], result: 'inserted', status: 'review', reviewReason: 'not_callable', code: null, detail: null, id: 2 },
    { index: 2, content: '合成清单：同一段故事之前已经导过一次。', title: null, triggers: ['花盆'], result: 'duplicate', status: null, reviewReason: null, code: null, detail: null, id: 3 },
    { index: 3, content: '合成清单：这条世界书的正文太长，不会截掉后硬塞进去。', title: null, triggers: ['远行'], result: 'rejected', status: null, reviewReason: null, code: 'too_long', detail: null, id: null },
  ], skipped: worldbook ? [{ index: 4, reason: 'disabled' }, { index: 0, reason: 'regex_key' }] : [], counts: { inserted: 2, review: 1, duplicate: 1, rejected: 1, skipped: worldbook ? 2 : 0 } };
}

export function memoryRecallSampleRounds() {
  return [
    { id: 3, at: '2026-11-18T00:00:00Z', windowId: 'sample', windowName: '样张小机', messageId: 12, messageExcerpt: '样张：还记得一起去看银河、吹过晚风的那一晚吗？', mode: 'keys+vector', surfaced: [{ entryId: 1, title: '一起看夏天的银河', focus: '看星空', score: 0.87, hits: [{ kind: 'trigger', word: '银河' }, { kind: 'long_alias', word: '那一晚一起看银河' }] }], blocked: [{ entryId: 2, title: '另一次看星星', focus: '远行', score: null, reason: 'already_surfaced' }, { entryId: 3, title: '路边的小店', score: 0.22, reason: 'below_threshold' }], raw: [] },
    { id: 2, at: '2026-11-17T23:30:00Z', windowId: 'sample', windowName: '样张小机', messageId: 11, messageExcerpt: null, mode: 'keys+vector', surfaced: [], blocked: [{ entryId: 4, title: null, focus: null, score: 0.19, reason: 'below_threshold' }], raw: [{ messageId: 7, at: '2026-10-15T10:20:00Z', speaker: '她', score: 0.73, excerpt: '样张原话：记得带一瓶热茶，等风小一点再去海边。' }, { messageId: 8, at: '2026-10-15T10:21:00Z', speaker: '样张小机', score: 0.62, excerpt: null }] },
    { id: 1, at: '2026-11-17T23:00:00Z', windowId: 'sample', windowName: '样张小机', messageId: 10, messageExcerpt: '样张：海边的风会不会很大。', mode: 'keys', surfaced: [], blocked: [{ entryId: 1, title: '一起去海边', reason: 'cooldown', word: '海边' }], raw: [] },
  ];
}

export function memoryExternalPageSamples() {
  return Array.from({ length: 120 }, (_, index) => {
    const id = index + 1;
    return { id: `ext-${id}`, workspaceId: 'companion', happenedAt: '2026-11-01 晨', type: null, createdAt: '2026-11-02T02:30:00Z', updatedAt: '2026-11-16T06:00:00Z',
      title: `外部合成记忆 ${id}`, focus: '分页样张', content: '这里是外部库分页样张，不是真实经历。', quote: null, quoteChecked: false,
      source: 'external', status: 'current', reviewReason: null, topics: ['一起出门', '看海'], confidence: 0.8, links: [] };
  });
}

export const memoryDevicesModule = `
import {memorySampleEntries,memoryImportSampleResult,memoryRecallSampleRounds,memoryPageSamples,memoryExternalPageSamples} from './memory-library-fixture.mjs';
window.memoryInitialStorage={local:localStorage.length,session:sessionStorage.length};
const scene=new URLSearchParams(location.search).get('scene');
const pagedScene=scene.startsWith('pages-')||scene.startsWith('before-pages-');
let entries=pagedScene?memoryPageSamples():scene==='empty'?[]:memorySampleEntries();
function memoryPage(route){
  const filters=new URL(route,'http://fixture.invalid').searchParams;
  const q=(filters.get('q')||'').toLocaleLowerCase();
  const rows=entries.filter(item=>(!filters.has('status')||item.status==='review')
    && (!q||[item.title,item.content,item.focus,...item.triggers,...item.aliases,...item.antiTriggers].some(value=>value?.toLocaleLowerCase().includes(q))));
  const cursor=Number(filters.get('cursor'))||0;
  const page=rows.slice(cursor,cursor+50);
  const ids=new Set(page.flatMap(item=>item.links?.map(link=>link.to)||[]));
  const related=entries.filter(item=>ids.has(item.id)&&!page.includes(item));
  return {entries:page,related,nextCursor:cursor+50<rows.length?String(cursor+50):null,
    total:entries.length,reviewCount:entries.filter(item=>item.status==='review').length,matched:rows.length};
}
const switches={companion:{library:true,recall:scene!=='external-a6'},desk:{library:true,recall:true}};
const at='2026-11-18T12:00:00Z';
const externalEntries=memorySampleEntries().slice(0,2).map(entry=>({...entry,status:'current',source:'external',reviewReason:null,topics:['一起出门','看海'],confidence:.8}));
externalEntries[0].links=[{to:externalEntries[1].id,why:'都记在那一周'}];
const goodRound={id:'external-sample',at,windowName:'陪伴窗',mode:'external',messageExcerpt:'窗台那朵花是哪天开的？',surfaced:[{entryId:'sample-one',title:'天还没亮就出门了',why:'对上了「窗台」「开花」。',hits:[]}],blocked:[{entryId:'lost',title:null,reason:'external',why:'有关联，但不是问的那朵花。'}]};
const badRound={...goodRound,id:'external-error',messageExcerpt:'你还记得我说过哪天开花吗？',surfaced:[],blocked:[],errorCode:'external_error',error:'库打不开'};
const externalPageEntries=memoryExternalPageSamples();
let started=/^external-(?:b(?:5|6|7|8|9|10)|pages-)/.test(scene)||scene==='external-a6';
const externalStatus=()=>{const present=started&&scene!=='external-b7'&&!/^external-b[1-4]$/.test(scene);return {started,connectedAt:scene==='external-a6'?at:null,entries:{state:present?'present':'missing',updatedAt:present?at:null,stale:scene==='external-b8'},recalls:{state:present?'present':'missing',updatedAt:present?at:null}};};
window.memoryFixture={calls:[],clipboardFake:true};
const prompt='这是一份合成样张提示词：请把你记得的事一行一条列出来，原话不改，带上触发词。';
Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async value=>{window.memoryFixture.copied=value===prompt;}}});
export const devices=[{id:'local',kind:'local',name:'这台电脑',state:'ready',enabled:true,capabilities:['login']}];
export const bridge={onOpenVoiceSettings:()=>()=>{},};
export const deviceSource={devices:()=>devices,subscribe:()=>()=>{},localBridge:()=>bridge};
export const createDeviceClient=()=>({deviceId:'local',device:()=>devices[0],revision:()=>0,key:(...parts)=>parts.join(':'),subscribe:()=>()=>{},dispose(){},bridge,
readGroupNames:async()=>({app:'工单群',home:'家里的群'}),
api:async(route,options={})=>{
  window.memoryFixture.calls.push({route,method:options.method||'GET'});
  if(route==='/api/user-notifications')return {notifications:[]};
  if(route==='/api/meetings')return {meetings:[]};
  if(route==='/api/workspaces/companion/memory-switches'||route==='/api/workspaces/desk/memory-switches'){
    const workspace=route.split('/')[3];
    if(options.method==='PUT')Object.assign(switches[workspace],options.body);
    return {workspace,...switches[workspace]};
  }
  if(/^\\/api\\/workspaces\\/(?:companion|desk)\\/memory\\/external$/.test(route)){
    if(scene==='external-409')throw Object.assign(Error('这个工作区在家里那台，请在家那台接外部记忆库。'),{status:409,code:'home_required'});
    return externalStatus();
  }
  const external='/api/workspaces/companion/memory/external';
  if(route===external+'/start'){started=true;return externalStatus();}
  if(route.startsWith(external+'/prompt?kind='))return {prompt:'合成提示词 · '+route.split('=').at(-1)+'\\n\\n这是记忆库接入说明的样张，不是真实路径。\\n{{在这里写库的名字…}}'};
  if(route.startsWith(external+'/entries')){
    const cursor=new URL(route,'http://fixture.invalid').searchParams.get('cursor')||'';
    const all=scene.startsWith('external-pages-')?externalPageEntries:externalEntries;
    const start=cursor?Number(cursor):0,page=all.slice(start,start+50);
    return {entries:page,updatedAt:at,skipped:scene==='external-b9'?1:0,truncated:false,nextCursor:start+50<all.length?String(start+50):null};
  }
  if(route===external+'/recall-log?limit=50')return {rounds:scene==='external-b10'?[badRound,goodRound]:[goodRound],skipped:0};
  if(route==='/api/memory/import-prompt')return {prompt};
  if(route==='/api/attachments/limits')return {count:10,requestBytes:4096};
  if(route==='/api/workspaces/companion/memory/import'){
    if(scene==='import-unknown')throw Object.assign(Error('认不出这份文件，酒馆世界书请到「酒馆世界书」那档。'),{status:422,code:'unknown_format'});
    window.memoryFixture.calls.at(-1).dryRun=options.body.dryRun===true;
    return memoryImportSampleResult(options.body.format==='worldbook');
  }
  if(route==='/api/workspaces/companion/memory/recall-log?limit=50')return {rounds:scene==='recall-empty'?[]:memoryRecallSampleRounds()};
  const list='/api/workspaces/companion/memory';
  if(route===list||route.startsWith(list+'?')){
    if(scene==='home-required')throw Object.assign(Error('请回家那台'),{status:409,code:'home_required'});
    return pagedScene&&!scene.startsWith('before-')?memoryPage(route):{entries};
  }
  if(route==='/api/workspaces/desk/memory')return {entries:[]};
  if(route.startsWith(list+'/')){
    if(scene==='rejected')throw Object.assign(Error('这段原话没有找到，请核对后再保存。'),{status:422,code:'quote_not_found'});
    const id=route.split('/')[5],entry=entries.find(item=>item.id===id);
    if(options.method==='DELETE'){entries=entries.filter(item=>item.id!==id);return {deleted:id};}
    const updated={...entry,...options.body,status:'current',reviewReason:null};entries=entries.map(item=>item.id===id?updated:item);
    return {entry:updated,demoted:[],warnings:[]};
  }
  throw Error('Unexpected sample route: '+route);
}});
`;
