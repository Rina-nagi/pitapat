import React from 'react';
import { companionWindowState } from './companionWindowState.js';
import './companion-relay.css';

export default function CompanionDormantNotice({ companion }) {
  const state = companionWindowState(companion);
  if (state?.relay) {
    const { from, to } = state.relay;
    return <p className="companion-dormant-notice" role="status">正在将对话{from ? `从「${from}」` : ''}接力到「{to}」…</p>;
  }
  return state?.label === '休眠' ? <p className="companion-dormant-notice">此窗口已休眠。发送消息后将在此继续对话，「{state.currentName}」随之转为休眠。</p> : null;
}
