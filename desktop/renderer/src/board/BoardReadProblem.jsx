import React from 'react';
import { ErrorState } from '../StatusMessage.jsx';
import { isOfflineError } from './board-data.js';

export function BoardOffline() {
  return <div className="board-state"><ErrorState as="section">
    <h2>家里连不上</h2>
    <p>我们家的线、单和地图都在服务器上。现在看不到最新状态，这里不显示本机那份旧数据。</p>
    <p className="board-state-note">连接恢复后再读。</p>
  </ErrorState></div>;
}

export function BoardLayerError({ message }) {
  return <div className="board-state"><ErrorState as="section"><h2>这一层读不到</h2><p>{message}</p></ErrorState></div>;
}

export default function BoardReadProblem({ error }) {
  return isOfflineError(error) ? <BoardOffline /> : <BoardLayerError message={error.message || '读取失败'} />;
}
