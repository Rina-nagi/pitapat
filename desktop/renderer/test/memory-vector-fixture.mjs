export const vectorSampleKey = 'invented-vector-sample-key-not-a-real-credential';
export const vectorScenes = ['unconfigured', 'testing', 'processing', 'done', 'unauthorized', 'unreachable', 'timeout', 'bad_response', 'unsafe', 'advanced', 'delete', 'onboarding'];

export const vectorDevicesModule = `
import {onboardingProgress,initialOnboarding} from '../src/onboardingProgress.js';
window.vectorInitialStorage={local:localStorage.length,session:sessionStorage.length};
const scene=new URLSearchParams(location.search).get('scene');
window.vectorFixture={calls:[]};
if(scene==='onboarding')onboardingProgress.save({...initialOnboarding(),deviceId:'local',workspaceId:'companion',mainWindowId:'sample',step:'vector',compactKind:'companion',mainAgent:'set'});
export const devices=[{id:'local',kind:'local',name:'这台电脑',state:'ready',enabled:true,capabilities:['login']}];
export const bridge={onOpenVoiceSettings:()=>()=>{},};
export const deviceSource={devices:()=>devices,subscribe:()=>()=>{},localBridge:()=>bridge};
let configured=['processing','done','delete'].includes(scene);
const switches={library:true,recall:true};
const settings=()=>({configured,baseUrl:'https://api.siliconflow.cn/v1',embedModel:'BAAI/bge-m3',rerankModel:'BAAI/bge-reranker-v2-m3',savedAt:configured?'2026-01-01T00:00:00Z':null,error:scene==='unsafe'?'key_file_unsafe':null,vectors:configured?{ready:scene==='processing'?18:24,missing:scene==='processing'?6:0}:{ready:0,missing:0}});
export const createDeviceClient=()=>({deviceId:'local',device:()=>devices[0],revision:()=>0,key:(...parts)=>parts.join(':'),subscribe:()=>()=>{},dispose(){},bridge,
readGroupNames:async()=>({app:'工单群',home:'家里的群'}),
api:async(route,options={})=>{
  window.vectorFixture.calls.push({route,method:options.method||'GET'});
  if(route==='/api/user-notifications')return {notifications:[]};
  if(route==='/api/meetings')return {meetings:[]};
  if(route==='/api/workspaces/companion/memory')return {entries:[]};
  if(route==='/api/workspaces/companion/memory/external')return {started:false,connectedAt:null,entries:{state:'missing'},recalls:{state:'missing'}};
  if(route==='/api/workspaces/companion/memory-switches'){
    if(options.method==='PUT')Object.assign(switches,options.body);
    return {workspace:'companion',...switches};
  }
  if(route==='/api/memory/vector-settings'){
    if(options.method==='PUT'){
      if(scene==='testing')return new Promise(()=>{});
      if(['unauthorized','unreachable','timeout','bad_response'].includes(scene))throw Object.assign(Error('合成服务商失败'),{status:422,code:scene});
      configured=true;
    }
    if(options.method==='DELETE')configured=false;
    return settings();
  }
  throw Error('Unexpected sample route: '+route);
}});
`;
