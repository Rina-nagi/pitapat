import { memoryOffline } from './memoryEntryPresentation.js';

export const externalTrust = '接入以后，小机写进这个工作区的召回文件会在小机的窗口里直接运行，能做的事和你自己运行的程序一样。';
export const externalRoute = id => `/api/workspaces/${encodeURIComponent(id)}/memory/external`;
export function externalError(error, starting = false) {
  if (typeof error.status !== 'number') return memoryOffline;
  return starting && error.status === 500 && !error.code ? '没能记下接入，请重试。' : error.message;
}
