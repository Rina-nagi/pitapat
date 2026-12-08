import { localResetTime } from './localResetTime.js';

export function humanReviewHoldLabel(hold) {
  if (hold?.reason === 'session_rejected') return '会话被拒 · 要换会话';
  if (hold?.reason === 'quota') {
    const reset = localResetTime(hold.releaseAt);
    return `额度用完 · ${reset}重置`;
  }
  return hold?.reason === 'cybersecurity' ? '被判停着 · 等你处理' : '';
}

export function holdNewSessionText(hold) {
  return ['cybersecurity', 'session_rejected'].includes(hold?.reason) ? '这个窗口被判停着，不写交接，直接换成空会话；排着的那一条不带过去。原来的会话留在会话记录里。' : '';
}

export function newSessionHow(hold) {
  return holdNewSessionText(hold) ? {} : { ifUnheld: true };
}

export function modelFailureLabel(failure) {
  return failure ? `模型报错 · ${failure.message}` : '';
}

export function windowIssueLabels(hold, failure) {
  return [humanReviewHoldLabel(hold), failure ? '模型报错' : ''].filter(Boolean);
}
