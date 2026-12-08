import React, { useEffect, useRef, useState } from 'react';
import { ErrorState } from './StatusMessage.jsx';
import Button from './Button.jsx';
import DocumentRenderer from './DocumentRenderer.jsx';
import OnboardingGuide from './OnboardingGuide.jsx';
import OnboardingTour from './OnboardingTour.jsx';
import { onboardingProgress } from './onboardingProgress.js';
import { userGuides } from './userGuides.js';
import './user-guides.css';
import './onboarding.css';
import { mainWindowsAmong } from './sideDirectory.js';

export default function UserGuides({ visible, client, devices, deviceClient, onNavigate, onReturn, onHome }) {
  const [selected, setSelected] = useState('usage'), [record, setRecord] = useState(null), [error, setError] = useState(''), [loading, setLoading] = useState(false);
  const mounted = useRef(false), reading = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const guide = userGuides.find(item => item.id === selected);
  const replay = async () => {
    if (reading.current) return;
    reading.current = true; setLoading(true); setError('');
    try {
      let target = onboardingProgress.read();
      if (!target?.mainWindowId) {
        const local = devices.find(device => device.kind === 'local');
        const localClient = local.id === client.deviceId ? client : deviceClient(local.id);
        const [main, { workspaces }, { sides }] = await Promise.all([localClient.api('/api/main-agent'), localClient.api('/api/workspaces'), localClient.api('/api/side-windows')]);
        const workspace = workspaces.find(item => item.id === main.workspace);
        const windows = workspace ? await mainWindowsAmong(localClient.api, workspace.windows, sides) : [];
        target = { deviceId: local.id, workspaceId: workspace?.id || '', mainWindowId: windows.length === 1 ? windows[0] : '' };
      }
      if (mounted.current) setRecord({ ...target, state: 'active', step: 'guide', guide: 'intro', tourStep: 1 });
    } catch { if (mounted.current) setError('还没读到主 agent，请连上本机后台后再试。'); }
    finally { reading.current = false; if (mounted.current) setLoading(false); }
  };
  const finish = () => { setRecord(null); onReturn(); };
  return <>
    <section className="user-guides" aria-label="用户指南" hidden={!visible || record?.guide === 'tour'}>
      {record ? <OnboardingGuide record={record} save={setRecord} onTour={() => setRecord({ ...record, guide: 'tour' })} onFinish={finish} onFullGuide={() => { setRecord(null); setSelected('usage'); }} /> : <>
        <h1>用户指南</h1><p>不会用的时候随时回来查，不用重新建窗。</p>
        <div className="user-guides-layout"><nav aria-label="指南列表">{userGuides.map(item => <Button variant="ghost" key={item.id} aria-current={selected === item.id ? 'page' : undefined} onClick={() => setSelected(item.id)}>{item.name}</Button>)}<Button variant="ghost" busy={loading} onClick={replay}>再看一遍引导</Button><Button variant="ghost" onClick={onHome}>返回首页</Button>{error && <ErrorState>{error}</ErrorState>}</nav><div className="user-guide-document"><h2>{guide.name}</h2><DocumentRenderer key={guide.id} markdown={guide.markdown} title={guide.name} /></div></div>
      </>}
    </section>
    <OnboardingTour record={record} device={record && (devices.find(device => device.id === record.deviceId) || { id: record.deviceId, kind: 'unknown' })} running={record?.guide === 'tour'} onNavigate={section => onNavigate(record, section)} onStep={tourStep => setRecord(value => ({ ...value, tourStep }))} onFinish={finish} />
  </>;
}
