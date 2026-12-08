import InspectorConsole from './InspectorConsole.jsx';
import InspectorOrders from './InspectorOrders.jsx';
import React, { useEffect, useState } from 'react';
import Icon from './Icon.jsx';
import Button from './Button.jsx';
import CloseButton from './CloseButton.jsx';
import TabList from './TabList.jsx';
import InspectorThreads from './board/InspectorThreads.jsx';
function Tabs({ items, value, onChange }) { return <TabList className="board-tabs inspector-tabs">{items.map(item => <Button variant="tab" className="inspector-tab" role="tab" aria-selected={value === item} key={item} onClick={() => onChange(item)}><Icon name={item.toLowerCase()} size={13} />{item}</Button>)}</TabList>; }
export default function Inspector({ api, open, onClose, orderRequest, onOrderRequestOpened, orders, orderRows, orderSequences, refreshOrders, providers, agents = {}, avatars = {}, workspaces, sideWindows, sideDirectory, client, rooms, connected, abort, setNotice, onOpenWindow, onSaveSettings, onChangeSession, onSendTopic, onSaveAvatar, onOpenBoard }) {
  const [tab, setTab] = useState('Orders');
  useEffect(() => { if (orderRequest) setTab('Orders'); }, [orderRequest]);
  return <aside className="right-inspector" hidden={!open} aria-label="Side panel"><div className="inspector-heading"><Tabs items={['Console', 'Orders', 'Threads']} value={tab} onChange={setTab} /><CloseButton aria-label="Close side panel" iconSize={14} onClick={onClose} /></div>{tab === 'Threads' ? <InspectorThreads api={api} open={open} agents={agents} avatars={avatars} workspaces={workspaces} sideWindows={sideWindows} sideDirectory={sideDirectory} client={client} connected={open && connected} onSendTopic={onSendTopic} onOpenBoard={onOpenBoard} /> : tab === 'Orders' ? open && <InspectorOrders api={api} open={open} connected={connected} request={orderRequest} onRequestOpened={onOrderRequestOpened} orderRows={orderRows} orderSequences={orderSequences} refreshOrders={refreshOrders} providers={providers} agents={agents} avatars={avatars} workspaces={workspaces} sideWindows={sideWindows} onSaveAvatar={onSaveAvatar} /> : open && <InspectorConsole client={client} agents={agents} rooms={rooms} workspaces={workspaces} sideWindows={sideWindows} connected={connected} abort={abort} setNotice={setNotice} onOpenWindow={onOpenWindow} onSaveSettings={onSaveSettings} onChangeSession={onChangeSession} />}</aside>;
}
