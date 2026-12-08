import React from 'react';
import Button from './Button.jsx';
import { ErrorState } from './StatusMessage.jsx';
import { memoryDate } from './memoryEntryPresentation.js';

const reasons = { already_surfaced: '这一段已经浮过', cooldown: '半小时内浮过别的，没提旧事先不浮', shared_word: '好几条共用这个词，分不清是哪条', per_turn_limit: '一句只浮一条，挑了别的', below_threshold: '打分没过线', anti_trigger: '你这句里有反触发词', rerank_limit: '一句中的太多，没轮上打分' };
const score = value => Number.isFinite(value) ? ` · 分数 ${value.toFixed(2)}` : '';

const modes = { keys: '只靠触发词', 'keys+vector': '触发词＋向量', external: '外部记忆库' };
const clip = value => Array.from(value).slice(0, 200).join('');
const externalWhy = item => clip(item.why ?? '外部记忆库没写原因');
function reasonText(item, surfaced, external) {
  if (!surfaced) return item.reason === 'external' ? externalWhy(item) : `${reasons[item.reason] || `其他（${item.reason}）`}${item.word ? ` · ${item.word}` : ''}`;
  if (item.hits.length) return item.hits.map(hit => `${hit.kind === 'long_alias' ? '长别名' : '触发词'}：${hit.word}`).join(' · ');
  return external ? externalWhy(item) : '意思相近（向量）';
}

export default function MemoryRecallRound({ round, expanded, onToggle }) {
  const raw = round.raw || [], window = round.windowName || round.windowId;
  const external = round.mode === 'external', failed = round.errorCode === 'external_error';
  return <article className="memory-entry memory-recall-round" data-round-id={round.id}>
    <Button variant="card" type="button" className="memory-entry-open" aria-expanded={expanded} onClick={onToggle}>
      <span className="memory-recall-meta"><span>{memoryDate(round.at)}{window ? ` · ${window}` : ''}</span>{failed ? <span>召回出错</span> : <span>浮了 {round.surfaced.length} / 候选 {round.surfaced.length + round.blocked.length}{raw.length ? ` · 原话 ${raw.length} 段` : ''}</span>}</span>
      <span className="memory-preview">{round.messageExcerpt === null ? '这句已撤回' : Array.from(round.messageExcerpt).slice(0, 120).join('')}</span>
      <span className="memory-entry-meta">{round.mode ? `${modes[round.mode] || round.mode} · ` : ''}{expanded ? '收起这一轮' : '展开这一轮'}</span>
    </Button>
    {expanded && <div className="memory-entry-details">
      {failed && <ErrorState>这一轮出错了：{clip(round.error)}。没放进旧事，聊天照常。</ErrorState>}
      <ul className="memory-recall-candidates">{[...round.surfaced, ...round.blocked].map((item, index) => {
        const surfaced = index < round.surfaced.length;
        return <li key={index}><div className="memory-entry-heading">{item.focus && <span className="memory-focus">{item.focus}</span>}<strong>{item.title ?? (external ? '快照里没有这条' : '这条已删')}</strong>{surfaced && <span className="memory-current">浮了</span>}{Number.isFinite(item.score) && <span className="memory-help">分数 {item.score.toFixed(2)}</span>}</div><p className="memory-help">{reasonText(item, surfaced, external)}</p></li>;
      })}</ul>
      {!!raw.length && <section className="memory-recall-raw"><h3>原话</h3><ul>{raw.map(item => <li key={item.messageId}><p className="memory-help">原话 · {memoryDate(item.at)} · {item.speaker}{score(item.score)}</p><p>{item.excerpt === null ? '这句已撤回' : item.excerpt}</p></li>)}</ul></section>}
    </div>}
  </article>;
}
