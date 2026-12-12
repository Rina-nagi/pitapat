const me = (id, text, extra = {}) => ({ id, side: 'me', text, messageId: `m-${id}`, ...extra });
const mouse = (id, text, extra = {}) => ({ id, side: 'mouse', text, ...extra });
const turns = list => list.map(turn => ({ type: 'turn', turn }));
const since = seconds => ({ type: 'connected', at: Date.now() - seconds * 1000 });
const phase = name => ({ type: 'phase', phase: name });
const line = connection => ({ type: 'connection', connection });

const A3 = '跳过的两个是真模型那格，要先下好模型才跑。它在你那台 Windows 上补跑过一次，也过了。';
const T = {
  q0: me('q0', '下模型那张怎么样了'),
  a0: mouse('a0', '对，你那台 Windows 801 秒只下到 56MB，所以改成断了从断点接着下。'),
  q1: me('q1', '样鼠，语音那张单交了吗'),
  a1: mouse('a1', '交了，昨晚一点多交的审，还在等审。'),
  q2: me('q2', '那你帮我看一眼它测试是不是全绿的'),
  a2: mouse('a2', '看了。Mac 那边全过；你那台 Windows 挑了四份，三十六个过、两个跳过，没有红的。', { tools: ['读了交付说明'] }),
  q3: me('q3', '跳过的两个是什么'),
  a3: mouse('a3', A3),
};
const talking = [since(161), phase('listen'), ...turns([T.q1, T.a1, T.q2, T.a2])];
const wentAway = [since(236), phase('listen'), ...turns([T.q2, T.a2, T.q3, { ...T.a3, spokenTo: A3.indexOf('它'), away: true }]), { type: 'away', seconds: 40 }];
const MICROPHONE_HELP = '在 iPhone「设置 → App → Safari → 麦克风」里允许，再重新拨打。';

const scenes = {
  '00-在哪打': { act: 'menu' },
  '01-接通中': { events: [] },
  '02-在听': { events: [since(161), phase('listen'), ...turns([T.q1, T.a1, { ...T.q2, hearing: true }])] },
  '03-在想': { events: [since(164), phase('think'), ...turns([T.q1, T.a1, T.q2, mouse('a2', '', { thinking: true })])] },
  '04-在说': { events: [since(192), phase('speak'), ...turns([T.q0, T.a0, T.q1, T.a1, T.q2, T.a2, T.q3, { ...T.a3, spokenTo: A3.indexOf('它') }])] },
  '05-被打断': { events: [since(195), phase('listen'), ...turns([T.q0, T.a0, T.q1, T.a1, T.q2, T.a2, T.q3, { ...T.a3, spokenTo: A3.indexOf('上补跑'), interrupted: true }, me('q4', '等一下，下模型要多久来着', { hearing: true })])] },
  '06-静音': { events: [since(242), phase('listen'), { type: 'muted', muted: true }, ...turns([T.q3, T.a3, me('q5', '好，你等我一下，我去倒杯水'), mouse('a5', '好，我在。')])] },
  '07-撤回先确认': { events: [since(320), phase('listen'), ...turns([T.q1, T.a1, me('rq', '把预览的端口改成 8080 吧'), mouse('ra', '好，改成 8080 了，在 vite.config.js 第 12 行。要我重启一下预览吗？')])], act: 'retract' },
  '08-最小化胶囊': { events: talking, act: 'minimize' },
  '09-胶囊在说': { events: [since(192), phase('speak'), ...turns([T.q3, { ...T.a3, spokenTo: A3.indexOf('补跑') }])], act: 'minimize' },
  '09-胶囊正在接上': { events: [...talking, line({ state: 'back' })], act: 'minimize' },
  '09-胶囊断了': { events: talking, act: 'minimize', later: [line({ state: 'dropped', message: '走开超过 5 分钟，已自动挂断。' })] },
  '09-胶囊长名字': { events: talking, act: 'minimize', query: { name: '很长很长的工作区名字用来看会不会撑破胶囊的那种名字' } },
  '09-胶囊在重连横幅下': { events: talking, act: 'minimize', query: { reconnecting: '1' } },
  '10-走开回来正在接上': { events: [...wentAway, line({ state: 'back' })] },
  '11-接上了接着说': { events: [...wentAway, line({ state: 'ok' }), ...turns([me('q6', '我回来了，刚才说到哪', { hearing: true })])] },
  '12-超过5分钟已挂断': { events: [...wentAway, line({ state: 'dropped', message: '走开超过 5 分钟，已自动挂断。' })] },
  '13-麦克风打不开': { events: [...wentAway, line({ state: 'micfail', message: '被别的 App 占着。' })] },
  '14-连不上': { events: [...wentAway, line({ state: 'lost', message: '连不上后台。' })] },
  '15-没有麦克风权限': { events: [{ type: 'problem', problem: { kind: 'microphone', message: MICROPHONE_HELP } }] },
  '16-转文字模型还没下好': { events: [{ type: 'problem', problem: { kind: 'model-downloading', progress: { done: 56.2 * 1024 * 1024, total: 239.5 * 1024 * 1024, speed: 70 * 1024, eta: 45 * 60 }, onlineAvailable: true } }] },
  '17-key不对额度用完': { events: [since(400), phase('listen'), ...turns([T.q1, T.a1, me('q6', '', { error: { kind: 'transcribe', message: 'ElevenLabs 的 key 不对。' } }), me('q7', '我刚说的你听到了吗'), mouse('a7', '听到了这句，上一句没转出来，你再说一遍？', { error: { kind: 'speak', message: 'ElevenLabs 额度用完了。' } })])] },
  '18-鼠那边出错': { events: [since(422), phase('listen'), ...turns([T.q2, T.a2, me('q8', '那帮我把它的交付说明念一下'), mouse('a8', '', { error: { kind: 'model', message: '请求太多，被限流了（429）。' } })])] },
  '19-连接断了正在重连': { events: [since(495), phase('listen'), ...turns([T.q2, T.a2, T.q3]), line({ state: 'reconnecting', attempt: 2 })] },
  '20-重连不上通话断了': { events: [since(521), phase('listen'), ...turns([T.q2, T.a2, T.q3]), line({ state: 'dropped', message: '连不上后台。' })] },
};

module.exports = { scenes, sceneNames: Object.keys(scenes) };
