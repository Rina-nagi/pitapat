import React, { useEffect, useState } from 'react';
import Dialog from './Dialog.jsx';
import { LoadingState } from './StatusMessage.jsx';
import { createConversationSelectionReader } from './conversationSelectionReader.js';

export default function SessionHandoffDialog({ api, windowId, session, onClose }) {
  const [result, setResult] = useState(null);
  useEffect(() => {
    if (!session.localSessionId) { setResult({ status: 'none' }); return; }
    const route = `/api/agents/${encodeURIComponent(windowId)}/sessions/${encodeURIComponent(session.localSessionId)}/handoff`;
    const reader = createConversationSelectionReader(route, () => api(route), { failure: () => true });
    void reader.start(({ data, selection, error }) => {
      if (error) setResult({ status: 'none' });
      else if (selection === route) setResult(data);
    });
    return reader.dispose;
  }, [api, windowId, session.localSessionId]);
  return <Dialog className="session-handoff-dialog" title="会话摘要" titleId="session-handoff-title" closeLabel="关闭会话摘要" onCloseRequest={onClose}>
    <p className="session-handoff-name">{session.title || session.sessionId}</p>
    {!result ? <LoadingState>加载中…</LoadingState> : result.status === 'written' ? <div className="session-handoff-text">{result.text}</div> : <p>{result.status === 'open' ? '还没写摘要' : '这一段没记下交接'}</p>}
  </Dialog>;
}
