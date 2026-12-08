import React from 'react';
import './search-hit.css';

export function snippetParts(text, marks) {
  const parts = [];
  let at = 0;
  for (const [start, length] of [...(Array.isArray(marks) ? marks : [])].sort((left, right) => left[0] - right[0])) {
    if (!Number.isInteger(start) || !Number.isInteger(length) || length <= 0 || start < at || start + length > text.length) continue;
    if (start > at) parts.push({ text: text.slice(at, start), hit: false });
    parts.push({ text: text.slice(start, start + length), hit: true });
    at = start + length;
  }
  if (at < text.length) parts.push({ text: text.slice(at), hit: false });
  return parts;
}

export function nameMarks(name, query) {
  const at = name.toLocaleLowerCase().indexOf(query.trim().toLocaleLowerCase());
  return at < 0 ? [] : [[at, query.trim().length]];
}

export default function SearchHitText({ text, marks, className }) {
  return <span className={className}>{snippetParts(String(text ?? ''), marks).map((part, index) => part.hit ? <mark key={index} className="search-hit-mark">{part.text}</mark> : part.text)}</span>;
}
