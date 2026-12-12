import { approvalSampleData } from './approval-sample-data.mjs';

export function sidebarSampleData(remote = false) {
  const data = approvalSampleData('meeting-pending');
  const avatar = './assets/dashboard-mascot.png';
  data.profile.name = '清晨窗边安静读书样张';
  data.sidebarProfile = data.profile;
  data.profileSynced = true;
  data.agents.sample.displayName = '样张鼠 · 很长的副窗工作名字';
  data.agents.sample.model = 'gpt-example-long-model';
  data.agents.sleep = { ...data.agents.sample, displayName: '样张鼠 · 已收起的长副窗名字' };
  data.agents.waiting = { ...data.agents.sample, displayName: '等待确认的样张鼠' };
  data.agents.expired = { ...data.agents.sample, displayName: '登录过期样张鼠', login: { needed: true, since: '2026-10-26T15:30:00Z', message: '样张登录过期，请重新登录。' } };
  for (const id of ['sleep', 'waiting', 'expired']) {
    data.avatars[id] = avatar;
    data.rooms[id] = { ...data.rooms.sample, approvals: {}, messages: [{ id: id + '-message', role: 'assistant', name: data.agents[id].displayName, text: '这是合成样张，不会触发真实操作。', date: '2026-10-26T16:00:00Z' }] };
  }
  data.rooms.sample.approvals = { sample: { requestId: 'sample', tool: 'read', title: '样张确认', input: {} } };
  data.rooms.waiting.approvals = { waiting: { requestId: 'waiting', tool: 'read', title: '等待确认', input: {} } };
  data.workspaces = [{ id: 'desk', displayName: '小桌子 · Workspace', windows: ['sample', 'sleep', 'expired'], workDir: '/sample' }, { id: 'empty', displayName: '空工作区', windows: [], workDir: '/sample/empty' }];
  data.sideWindows = ['sample', 'sleep'].map(id => ({ id, workspace: 'desk', displayName: data.agents[id].displayName, side: { parent: 'parent', branch: 'sample-line', parentThread: '非常长的样张工作线名称用于验证不重叠', collected: id === 'sleep' } }));
  data.sideWindowWorkspaces = [{ workspace: 'desk', limit: 3, awake: 1, collectedCount: 1 }];
  const collectedPage = { sides: data.sideWindows.filter(side => side.side.collected), nextCursor: null };
  data.api = async route => {
    if (route === '/api/side-windows?collected=1&workspace=desk') return structuredClone(collectedPage);
    throw Error('Unexpected sample route ' + route);
  };
  data.sideDirectory = { note() {}, want() {}, resumed() {} };
  data.sideWindowQueued = [];
  data.orders = [{ id: 'SAMPLE-001', title: '这是一条合成工单', status: 'in_progress', assignee: 'sample' }];
  if (remote) Object.assign(data, { agents: {}, rooms: {}, workspaces: [], sideWindows: [], orders: [], meetingRequests: [], transport: 'disconnected' });
  return data;
}

export const sidebarDevicesModule = `
export const bridge={onOpenVoiceSettings:()=>()=>{},startLogin(){},navigateBrowser:async()=>{},getBrowserState:async()=>({url:'about:blank',title:''}),onBrowserState:()=>()=>{},showBrowser:async()=>{},hideBrowser:async()=>{},setBrowserBounds:async()=>{},goBackBrowser:async()=>{},reloadBrowser:async()=>{},stopBrowser:async()=>{}};
export const devices=[{id:'local',kind:'local',name:'这台电脑',state:'ready',enabled:true,capabilities:['login']},{id:'remote',kind:'ssh',name:'离线样张设备',state:'offline',reason:'dropped',enabled:true,capabilities:[]}];
export const deviceSource={devices:()=>devices,subscribe:()=>()=>{},localBridge:()=>bridge,retry:async()=>{}};
export const createDeviceClient=(_source,id='local')=>({deviceId:id,device:()=>id==='home'?{id:'home',kind:'web',name:'样张家',state:'ready',enabled:true,capabilities:[]}:devices.find(device=>device.id===id),revision:()=>1,key:(...parts)=>[id,...parts].join(':'),dispose(){},subscribe:()=>()=>{},bridge:id==='local'?bridge:undefined,
 readGroupNames:async()=>({app:'工单群',home:'样张家群'}),
 api:async route=>{if(route==='/api/meetings')return {meetings:[]};if(route==='/api/orders/meta/states')return {states:['assigned','in_progress']};if(route.startsWith('/api/orders?')){const q=new URLSearchParams(route.split('?')[1]||'').get('q'),row={id:'SAMPLE-001',title:'这是一条合成工单',status:'in_progress',assignee:'primary'};return {orders:!q||row.id.includes(q)?[row]:[],nextCursor:null};}if(route.startsWith('/api/orders/'))return {id:'SAMPLE-001',title:'这是一条合成工单',status:'in_progress',assignee:'primary',description:'用于查看辅助字号，不是实际工单。\\n\\n> 引用一行说明\\n\\n带 \`行内代码\` 和 [参考链接](https://example.com)。',logs:[],logs_count:0,logs_cursor:null,timeline:[],timeline_count:0,timeline_cursor:null};if(route.startsWith('/api/logs'))return {entries:[{seq:1,ts:'2026-10-26T16:00:00Z',level:'info',agent:null,text:'合成日志，后台没有实际操作。'}],oldest:1,newest:1};if(route==='/api/projects?archived=all')return [];if(route.startsWith('/api/threads?'))return {threads:[],nextCursor:null};if(route==='/api/asks')return {asks:[]};if(route==='/api/threads')return [];throw Error('样张未配置接口：'+route)}
});
`;
