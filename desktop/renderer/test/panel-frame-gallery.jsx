import React, { useRef } from 'react';
import { createRoot } from 'react-dom/client';
import MobileFilePage from '../mobile/MobileFilePage.jsx';
import MobileCrewHeader from '../mobile/MobileCrewHeader.jsx';
import MobileWelcome from '../mobile/MobileWelcome.jsx';
import DeviceUsage, { UsageSummary } from '../src/DeviceUsage.jsx';
import UsageDetails from '../src/UsageDetails.jsx';
import TodoPanel from '../src/TodoPanel.jsx';
import ImageViewer from '../src/ImageViewer.jsx';
import GroupConversation from '../src/GroupConversation.jsx';
import { client, noop, fontOrder } from './panel-frame-fixture.mjs';
import { calls, crew } from './device-frame-fixture.mjs';
const query = new URLSearchParams(location.search), kind = query.get('case'), mobile = query.get('platform') === 'mobile';
const tab = { key: 'sample-html', deviceId: 'home', location: 'home', path: 'sample.html', name: 'sample.html', requestId: 1 };
const todo = { sessionId: 'sample', items: Array.from({ length: 7 }, (_, i) => ({ title: i ? `检查第 ${i + 1} 项的换行和阅读顺序` : '长文字'.repeat(24), status: i === 1 ? 'in_progress' : i < 3 ? 'done' : 'pending' })), reminded: true, turnsSinceUpdate: 3 };
function Gallery() {
  const container = useRef(null);
  if (kind === 'fonts-welcome') return <MobileWelcome session={{ phase: 'welcome', standalone: true }} onPair={noop} />;
  let content;
  if (kind === 'fonts-usage') content = <div className="device-page"><DeviceUsage client={client} agents={crew.agents} connected health={{ capabilities: ['usage'] }} revision={1} visible mobile={mobile} onDetail={noop} /></div>;
  else if (kind === 'fonts-usage-details') content = <div className="device-page"><UsageDetails data={calls} agents={crew.agents} enabled onMore={noop} summary={<UsageSummary total={calls.total} />} /></div>;
  else if (kind === 'fonts-file') content = <MobileFilePage tab={{ ...tab, path: 'notes.md', name: 'notes.md' }} files={[tab]} deviceName="样张电脑" client={client} connected capabilities={client.device().capabilities} onBack={noop} onSelect={noop} onClose={noop} onPersistable={noop} onRetryDevice={noop} />;
  else if (kind === 'fonts-todo') content = <TodoPanel todo={todo} disconnected containerRef={container} closeLabel="收起待办" />;
  else if (kind === 'fonts-members' || kind === 'fonts-members-empty') content = <><MobileCrewHeader name="合成群成员" crew={kind === 'fonts-members-empty' ? { agents: {}, rooms: {} } : crew} connected onBack={noop} /><GroupConversation messages={[{ id: 'order', date: '2026-11-06T10:00:00Z', orderCard: { ...fontOrder, comment: '核对字阶和长文字。' } }]} /></>;
  else if (kind === 'fonts-image') content = <ImageViewer url="./assets/dashboard-mascot.png" name="合成样张.png" modal onClose={noop} />;
  else content = <MobileFilePage tab={tab} files={[tab]} deviceName="样张电脑" client={client} connected capabilities={client.device().capabilities} onBack={noop} onSelect={noop} onClose={noop} onPersistable={noop} onRetryDevice={noop} />;
  return <main ref={container} className={mobile ? 'mobile-shell' : 'conversation-pane'} style={{ position: 'relative', height: '100dvh', minHeight: 0 }}>{content}</main>;
}
createRoot(document.getElementById('root')).render(<Gallery />);
