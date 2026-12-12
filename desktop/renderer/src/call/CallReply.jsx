import React, { useMemo } from 'react';
import { LinkSimpleIcon } from '@phosphor-icons/react/dist/csr/LinkSimple';
import { growingReply, replyParts, spokenAt } from './callReplyParts.js';

const Cut = () => <span className="call-cut" aria-hidden="true" />;
const STYLED = { plain: React.Fragment, strong: 'strong', code: 'code' };

function cutOf(parts, at) {
  if (at == null) return null;
  for (const [index, part] of parts.entries()) {
    if (part.kind === 'text') {
      const span = part.spans.find(item => item.to > at);
      if (span) return { part, at: Math.max(at, span.from) };
    } else if (part.start >= at) return parts[index - 1]?.kind === 'text' ? { part: parts[index - 1], at: parts[index - 1].end } : null;
  }
  return null;
}

function Span({ text, span, at, cut }) {
  const Tag = STYLED[span.kind], split = at == null ? span.to : Math.min(span.to, Math.max(span.from, at));
  const said = text.slice(span.from, split), unsaid = text.slice(split, span.to);
  return <Tag>
    {said}{cut === split && span.from <= cut && cut < span.to && <Cut />}
    {unsaid && <span className="call-unsaid">{unsaid}</span>}
  </Tag>;
}

function Prose({ text, part, at, cut }) {
  const here = cut?.part === part ? cut.at : null;
  return <p className="call-reply-text">
    {part.spans.map(span => <Span key={span.start} text={text} span={span} at={at} cut={here} />)}
    {here === part.end && <Cut />}
  </p>;
}

function Table({ part }) {
  return <div className="call-card-scroll">
    <table>
      {part.head && <thead><tr>{part.head.map((cell, index) => <th key={index}>{cell}</th>)}</tr></thead>}
      <tbody>{part.rows.map((row, index) => <tr key={index}>{row.map((cell, column) => <td key={column}>{cell}</td>)}</tr>)}</tbody>
    </table>
  </div>;
}

function Card({ part, said }) {
  return <figure className={`call-card${said ? '' : ' call-unsaid'}`} data-call-card={part.kind}>
    {part.kind === 'code' && <>{part.lang && <figcaption className="call-card-label">{part.lang}</figcaption>}<pre><code>{part.code}</code></pre></>}
    {part.kind === 'table' && <Table part={part} />}
    {part.kind === 'url' && <><LinkSimpleIcon size={16} weight="light" aria-hidden="true" /><span>{part.url}</span></>}
  </figure>;
}

export default function CallReply({ turn }) {
  const text = turn.text || '', spokenTo = turn.spokenTo, growing = growingReply(turn);
  const parts = useMemo(() => replyParts(text, spokenTo, growing), [text, spokenTo, growing]);
  const at = spokenAt(parts, spokenTo), cut = at != null && at < text.length ? cutOf(parts, at) : null;
  return <div className="call-reply">
    {parts.map(part => part.kind === 'text'
      ? <Prose key={part.start} text={text} part={part} at={at} cut={cut} />
      : <Card key={part.start} part={part} said={at == null || at >= part.end} />)}
  </div>;
}
