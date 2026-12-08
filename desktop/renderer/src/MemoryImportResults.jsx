import React from 'react';
import { EmptyState } from './StatusMessage.jsx';
import { memoryImportReason } from './memoryImportPresentation.js';

export default function MemoryImportResults({ result, imported }) {
  const { counts, results, skipped } = result;
  return <section className="memory-import-results" aria-label={imported ? '导入结果' : '预览结果'}>
    <h3>{imported ? '导入结果' : '预览结果'}</h3>
    <p className="memory-count" role="status">{imported ? '已写入' : '会写入'} {counts.inserted} · 其中待审 {counts.review} · 已经有了 {counts.duplicate} · 进不去 {counts.rejected} · 跳过或丢掉 {counts.skipped}</p>
    <ul className="memory-import-rows">{results.map(item => {
      const review = item.result === 'inserted' && item.status === 'review';
      const label = item.result === 'duplicate' ? '已经有了' : item.result === 'rejected' ? '进不去' : review ? imported ? '已进待审' : '进待审' : imported ? '已入库' : '会入库';
      const reason = memoryImportReason(item.result === 'duplicate' ? 'duplicate' : review ? item.reviewReason : item.code, item.detail || item.error);
      return <li key={item.index} className="memory-import-row" data-result={review ? 'review' : item.result}><p>{Array.from(item.content).slice(0, 80).join('')}</p><p className="memory-help">触发词：{item.triggers.length ? item.triggers.join('、') : '无'}</p><p className="memory-import-outcome">{label}{reason ? ` · ${reason}` : ''}</p></li>;
    })}</ul>
    {!!skipped.length && <section className="memory-import-skipped"><h3>跳过或丢掉的</h3><ul>{skipped.map((item, index) => <li key={index}>{item.line !== undefined ? `第 ${item.line} 行` : `条目 #${item.index}`} · {memoryImportReason(item.reason, item.detail || item.error)}</li>)}</ul></section>}
    {!results.length && !skipped.length && <EmptyState>没有找到可以导入的条目，请检查清单或文件。</EmptyState>}
  </section>;
}
