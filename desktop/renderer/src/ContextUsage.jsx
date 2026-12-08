import React from 'react';
import { contextText } from './usageText.js';

export default function ContextUsage({ context, label }) {
  return <span>{contextText(context, label)}</span>;
}
