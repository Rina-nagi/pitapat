import React from 'react';
import { createRoot } from 'react-dom/client';
import ModelControls from '../src/ModelControls.jsx';
import '../src/style.css';
import '../src/conversation.css';

const scene = new URLSearchParams(location.search).get('scene');
const rows = [
  { id: 'fixture-a', brain: { runner: 'pi', provider: 'openai', model: 'gpt-6-astra' } },
  { id: 'fixture-b', brain: { runner: 'claude', provider: 'claude', model: 'sonnet', account: 'second' } },
  { id: 'fixture-c', brain: { runner: 'pi', provider: 'kimi-coding', model: 'k3' } },
];
if (scene === 'long') rows[1].brain.model = '很长的模型名字'.repeat(10) + 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.repeat(5);
const magpieModels = Array.from({ length: 40 }, (_, index) => ({ id: `magpie/model-${index + 1}`, name: `Magpie 型号 ${index + 1}`, supplier: index < 30 ? 'auto' : 'codex', supplierName: index < 30 ? null : 'codex' }));
if (scene === 'magpie') rows.push(...Array.from({ length: 9 }, (_, index) => ({ id: `fixture-saved-${index}`, brain: { runner: 'pi', provider: 'magpie', model: `magpie/model-${index + 1}` } })));
const loginProviders = [{ id: 'claude', name: 'Claude', accounts: [{ id: 'second', name: 'second@example.test', loggedIn: true }] }];
const requests = [];
let favorites = ['empty', 'unconfirmed'].includes(scene) ? [] : rows;
let failRead = false, failWriteRead = scene === 'unconfirmed';
const currentWindow = { transport: 'local', runner: 'pi', provider: 'openai', model: 'gpt-6-astra' };
const client = { revision: () => 0, device: () => ({ kind: 'local' }), async api(route, options = {}) {
  requests.push({ route, method: options.method || 'GET', body: options.body });
  if (route.includes('/login/models')) return { models: scene === 'magpie' ? magpieModels : [{ id: 'gpt-6-astra', name: 'GPT-6 Astra' }] };
  if (options.method === 'POST' && route.endsWith('/switch')) {
    if (scene === 'busy') throw { status: 409, code: 'agent_busy' };
    if (scene === 'pending') return new Promise(resolve => { window.favoriteSample.finishSwitch = () => resolve({ via: 'settings', restart: { queued: true } }); });
    return { ok: true };
  }
  if (options.method === 'POST') {
    if (scene === 'full') {
      favorites = [...rows, ...Array.from({ length: 7 }, (_, index) => ({ id: `fixture-other-${index}`, brain: { runner: 'pi', provider: 'openai', model: index === 0 ? 'gpt-6' : `saved-${index}` } }))];
      throw { status: 409, code: 'favorites_full' };
    }
    const brain = options.body.brain;
    if (!favorites.some(row => JSON.stringify(row.brain) === JSON.stringify(brain))) favorites = [...favorites, rows.find(row => JSON.stringify(row.brain) === JSON.stringify(brain)) || { id: `fixture-added-${favorites.length}`, brain }];
    if (failWriteRead) { failRead = true; failWriteRead = false; }
    return { ok: true };
  }
  if (options.method === 'DELETE') { favorites = favorites.filter(row => row.id !== decodeURIComponent(route.split('/').at(-1))); return { ok: true }; }
  if (failRead) { failRead = false; throw Error('Fixture read failed after saved write'); }
  if (scene === 'loading') await new Promise(resolve => { window.favoriteSample.finishRead = resolve; });
  return { favorites, hidden: scene === 'full' ? 2 : 0, candidates: [
    { runner: 'pi', provider: 'openai', name: 'ChatGPT', models: [{ id: 'gpt-6-astra', name: 'GPT-6 Astra' }, { id: 'gpt-6', name: 'GPT-6' }] },
    { runner: 'claude', provider: 'claude', name: 'Claude', models: [], defaultLoggedIn: true, accounts: [{ id: 'second', subscriptionType: 'Max' }] },
    { runner: 'pi', provider: 'kimi-coding', name: 'Kimi', models: [{ id: 'k3', name: 'K3' }] },
    ...(scene === 'magpie' ? [{ runner: 'pi', provider: 'magpie', name: 'Magpie', models: magpieModels }] : []),
  ] };
} };
window.favoriteSample = { requests, saved: () => favorites };
createRoot(document.getElementById('root')).render(<main className="favorite-sample"><p>示例工作区</p><div className="favorite-sample-composer"><textarea aria-label="消息" placeholder="说句话…" /><ModelControls client={client} providers={loginProviders} currentWindow={currentWindow} windowId="sample-window" runner="pi" provider="openai" model="gpt-6-astra" capabilities={{ modelSelection: true, modelRequired: true }} ready onSave={async value => value} /></div></main>);
