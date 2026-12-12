import { approvalSampleData } from './approval-sample-data.mjs';

export function controlSampleData(scene) {
  const data = approvalSampleData(scene.startsWith('meeting') ? 'meeting-pending' : 'tool-pending');
  Object.assign(data.agents.sample, {
    permissions: 'ask', kimiCu: true, idleShutdown: false, compactKind: 'work', lifetick: false,
    wakeMessage: '醒来看看今天的计划。', autoCompactAvailable: true, autoCompact: true,
    washRule: { modes: ['tokens', 'compactions'], fixedLimit: null },
    autoWash: { enabled: true, by: 'tokens', limit: 300000 }, autoWashActive: true,
  });
  Object.assign(data.rooms.sample, { context: { tokens: 24500, window: 200000 }, compactions: 2 });
  data.sessions.sample = { sessions: [], currentLocalSessionId: null };
  if (scene === 'acp-effort') Object.assign(data.agents.sample, { runner: 'acp', provider: 'kiro', model: 'claude-opus-5.5', effort: 'low' });
  return data;
}

export const controlBridgeModule = `
export const bridge={onOpenVoiceSettings:()=>()=>{},
  startLogin(){},installKimiCu:async()=>({opened:true}),navigateBrowser:async()=>{},
  getBrowserState:async()=>({url:'about:blank',title:'样张浏览器',canGoBack:true}),onBrowserState:()=>()=>{},
  showBrowser:async()=>{},hideBrowser:async()=>{},setBrowserBounds:async()=>{},goBackBrowser:async()=>{},reloadBrowser:async()=>{},stopBrowser:async()=>{}
};
export const devices=[{id:'local',kind:'local',name:'样张电脑',state:'ready',enabled:true,capabilities:['login']}];
export const deviceSource={devices:()=>devices,subscribe:()=>()=>{},localBridge:()=>bridge};
export const createDeviceClient=()=>({deviceId:'local',device:()=>devices[0],revision:()=>1,key:(...v)=>v.join(':'),dispose(){},subscribe:()=>()=>{},bridge,
  health:async()=>({now:'2026-10-26T16:00:11Z',startedAt:'2026-10-26T16:00:00Z',capabilities:['agent-status-detail','agent-restart-wake']}),
  api:async route=>{if(route==='/api/user-notifications')return {notifications:[]};if(route==='/api/meetings')return {meetings:[]};if(route==='/api/integrations/kimi-cu')return {installed:true};if(route==='/api/login/providers')return {providers:[]};if(route.startsWith('/api/login/models'))return {models:new URLSearchParams(location.search).get('scene')==='acp-effort'?[{id:'claude-opus-5.5',name:'claude-opus-5.5',thinkingLevels:['low','medium','high','xhigh','max']}]:[]};if(route==='/api/threads')return [];throw Error('样张未配置接口：'+route)}
});
`;
