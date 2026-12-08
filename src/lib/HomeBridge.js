const HomeConnection = require('./HomeConnection');
const { attachmentTimeout } = require('./home-dm-attachments');
const HomeThreadProtocol = require('./HomeThreadProtocol');
const HomeInbox = require('./HomeInbox');
const HomePrefixTable = require('./homePrefixTable');
const HomeBackground = require('./HomeBackground');
const HomeCommands = require('./HomeCommands');
const HomeGroupView = require('./HomeGroupView');
const HomeDelivery = require('./HomeDelivery');
const HomeObservation = require('./home-bridge-observe');
const HomeDmSent = require('./HomeDmSent');
const HomeHeartbeat = require('./HomeHeartbeat');
const HomeWake = require('./HomeWake');
const { loadHomeWake } = require('./home-wake-config');
const HomeGroupSettings = require('./HomeGroupSettings');
const homePresence = require('./homePresence');
const homeRoster = require('./homeRoster');
const { RosterPusher } = require('./home-roster-push');
const MachineIdentity = require('./machine-identity');
const { createSay } = require('./logbook');
const normalizeHomeGroup = require('./normalizeHomeGroup');

class HomeBridge {
  constructor({ config, heartbeatConfig = null, manager, directory, logbook, timing = {}, groupSettings = null, getMemoryRecall, commandHandlers }) {
    this.config = config;
    this.threadProtocol = new HomeThreadProtocol(config.kind);
    this.prefixes = new HomePrefixTable({ kind: config.kind, orderPrefixes: config.orderPrefixes,
      say: (level, text) => this.say(level, text), projects: controller => this._get(controller, '/api/projects'),
      current: controller => this._current(controller), running: () => this.running });
    this.orderPrefixes = this.prefixes.list;
    this.manager = manager;
    this.timing = { poll: 15000, probe: 60000, retry: 3000, cap: 60000, request: 5000, data: 10000, delivery: 1000, heartbeat: 60000, wake: 2000, presence: 20000, ...timing };
    this.connection = new HomeConnection({ tokenFile: config.tokenFile, kind: config.kind, timeoutMs: this.timing.request,
      homeGroupRoom: config.group?.room ?? null });
    this.say = createSay({ logbook, kind: 'home-bridge' });
    this.commands = new HomeCommands({ directory, kind: config.kind, handlers: commandHandlers,
      get: (controller, endpoint) => this._get(controller, endpoint),
      post: (endpoint, body) => this._request('post', endpoint, body),
      current: controller => this._current(controller), say: this.say });
    this.groupSettings = groupSettings || new HomeGroupSettings(directory, { say: this.say });
    this.dmSent = new HomeDmSent(directory, this.say);
    this.group = config.group ? new HomeGroupView({ config: config.group, kind: config.kind, senderNames: config.senderNames,
      connected: () => this.connected, post: body => this._request('post', '/api/group/chat', body),
      download: endpoint => this._request('download', endpoint), say: this.say,
      get: endpoint => this._request('get', endpoint), getRoster: () => homeRoster(manager.list()),
      // The hold hit its bound with no new boundary in sight: the home is not
      // answering history, so take the same disconnect-reconnect path a failed
      // poll takes (deferred out of the live-event pipeline).
      onOverflow: () => {
        const controller = this.controller;
        if (controller) setImmediate(() => this._failed(controller,
          Object.assign(new Error('hold_overflow'), { code: 'hold_overflow' })));
      },
      normalize: row => normalizeHomeGroup(row, 'history', this.orderPrefixes) }) : null;
    this.inbox = new HomeInbox({ getWindows: () => manager.list(), observe: (record, acknowledge) => this._observe(record, acknowledge),
      baselineMessage: message => this.group?.append(message, 'history'),
      senderNames: config.senderNames, orderPrefixes: this.orderPrefixes, say: this.say,
      refreshPrefixes: config.kind === 'mousecrew' ? prefix => this.refreshPrefixes(prefix) : null,
      // A line handed on later fails like one handled inside the stream callback (a broken
      // receive); between connections there is no controller to fail, so say so instead.
      onFailure: error => (this.controller ? this._failed(this.controller, error)
        : this.say('warn', `这条没交出去（${error?.code || 'receive_failed'}）：家桥没连着`)) });
    this.background = new HomeBackground({ getWindows: () => manager.list(), say: this.say,
      ack: (target, dmId, status) =>
        this._request('post', `/api/dm/${encodeURIComponent(target)}/ack`, { dmId, status }) });
    this.delivery = new HomeDelivery({ manager, directory, kind: config.kind, dmReplyHint: config.replyHints?.dm,
      connected: () => this.connected, getMemoryRecall,
      get: endpoint => this._request('get', endpoint),
      post: (endpoint, body) => this._request('post', endpoint, body),
      download: endpoint => this._request('download', endpoint), say: this.say,
      groupSettings: this.groupSettings, dmSent: this.dmSent,
      onDmStart: (target, startedAt) => this.heartbeat?.recordDmStart(target, startedAt) });
    this.observation = new HomeObservation({ delivery: this.delivery, group: this.group, manager, say: this.say });
    this.heartbeat = new HomeHeartbeat({ config: heartbeatConfig, manager, delivery: this.delivery,
      directory, say: this.say, intervalMs: this.timing.heartbeat });
    const wakeConfig = loadHomeWake(directory);
    this.wake = new HomeWake({ config: wakeConfig, manager, delivery: this.delivery,
      directory, say: this.say, intervalMs: this.timing.wake });
    this.presenceFailed = false;
    this.rosterPush = new RosterPusher({
      manager, get: (controller, endpoint) => this._get(controller, endpoint),
      request: (method, endpoint, body) => this._request(method, endpoint, body),
      group: this.group,
      snapshot: () => this.config.kind === 'mousecrew' && this.connected
        ? { controller: this.controller, windows: this.manager.list(), homeRoster } : null,
      deviceId: () => this.rosterDevice(),
      say: this.say,
      isCurrent: controller => this._current(controller),
      authError: error => this._authError(error),
      onFatal: (controller, error) => this._failed(controller, error),
    });
    this.machineIdentity = new MachineIdentity({ directory });
    this._device = undefined;
    this.timers = new Set();
    this.controller = null;
    this.running = false;
    this.route = 'private';
    this.privateProbeAt = 0;
    this.connected = false;
    this.failures = 0;
    this.error = null;
    this.retryMs = null;
  }

  start() {
    if (this.running) return;
    this.running = true;
    if (this.config.kind === 'mousecrew') {
      // Presence covers connect/reconnect and retries. A mousecrew home also needs
      // local roster changes before a new window's first reply. Row picking, the
      // last-pushed fingerprint and failure wording live in RosterPusher.
      this.onLocalRoster = () => {
        if (this.connected) void this.rosterPush.push(this.controller, this.manager.list(), homeRoster);
      };
      this.manager.on('roster:local', this.onLocalRoster);
    }
    this.delivery.start();
    this.heartbeat.start();
    this.wake.start();
    this.serviceTimer = setInterval(() => this.delivery.tick(), this.timing.delivery);
    this.serviceTimer.unref?.();
    void this._connect();
  }

  retry() {
    if (!this.running) return;
    this._cancel();
    this.failures = 0;
    this.retryMs = null;
    this.route = 'private';
    void this._connect();
  }

  destroy() {
    this.running = false;
    if (this.onLocalRoster) this.manager.off('roster:local', this.onLocalRoster);
    this.commands.destroy();
    this.heartbeat.destroy();
    this.wake.destroy();
    this.delivery.destroy();
    this.dmSent.stop();
    clearInterval(this.serviceTimer);
    this._cancel();
    this.group?.emit('close');
    this.group?.removeAllListeners();
  }

  rosterDevice() {
    return this.config.kind === 'mousecrew' ? this._deviceId() : null;
  }

  status() {
    return { enabled: true, connected: this.connected, route: this.route,
      error: this.error, retryMs: this.retryMs, baselineCount: this.inbox.baselineCount,
      ...this.observation.status(),
      heartbeat: this.heartbeat.status(), wake: this.wake.status() };
  }

  async _connect() {
    if (!this.running) return;
    if (this.route === 'public' && Date.now() >= this.privateProbeAt) this.route = 'private';
    const controller = new AbortController();
    this.controller = controller;
    this.retryMs = null;
    try {
      let history;
      try { history = await this._get(controller, '/api/group/history?room=all&limit=200&paged=1'); }
      catch (error) {
        if (!this._current(controller)) return;
        if (this.route !== 'private' || this._authError(error)) throw error;
        this._fallback();
        history = await this._get(controller, '/api/group/history?room=all&limit=200&paged=1');
      }
      if (!this._current(controller)) return;
      await this.prefixes.refresh(controller);
      if (!this._current(controller)) return;
      this._history(history);
      const opened = new Set();
      for (const [kind, endpoint] of [['group', '/api/group/events?rooms=all'], ['dm', '/api/dm/events']]) {
        void this.connection.get(this._base(), endpoint, controller.signal, {
          onOpen: () => {
            if (!this._current(controller)) return;
            opened.add(kind);
            if (opened.size === 2) {
              this.connected = true;
              this.group?.emit('connection', { connected: true });
              this.connectedAt = Date.now();
              this.error = null;
              this.say('info', `已连家（${this.route === 'private' ? '内网' : '公网'}）`);
              this.delivery.tick();
              // The server's roster copy lives in memory only: every (re)connect
              // must push the whole roster again — and the thread rows used to
              // pick it belong to the previous connection, not this home.
              this.rosterPush.reset();
              void this._presence(controller);
            }
            if (kind === 'dm') void this._pending(controller).catch(error => this._failed(controller, error));
          },
          onEvent: event => {
            if (!this._current(controller)) return;
            if (kind === 'group') {
              this._orderCard(event);
              this.inbox.group(event);
            } else this.inbox.dm(event);
          },
        }).catch(error => this._failed(controller, error));
      }
      this._later(() => this._poll(controller), this.timing.poll);
      if (this.route === 'public') this._later(() => this._probe(controller), Math.max(0, this.privateProbeAt - Date.now()));
    } catch (error) { this._failed(controller, error); }
  }

  async _poll(controller) {
    try {
      const history = await this._get(controller, '/api/group/history?room=all&limit=200&paged=1');
      if (!this._current(controller)) return;
      this._history(history);
      await this._pending(controller);
      if (!this._current(controller)) return;
      if (this.connected && Date.now() - this.connectedAt >= this.timing.poll) this.failures = 0;
      this._later(() => this._poll(controller), this.timing.poll);
    } catch (error) { this._failed(controller, error); }
  }

  async _pending(controller) {
    void this.commands.poll(controller);
    const payload = await this._get(controller, '/api/dm/pending');
    if (!this._current(controller)) return;
    if (!Array.isArray(payload?.pending)) throw Object.assign(new Error('invalid_pending'), { code: 'invalid_pending' });
    for (const event of payload.pending) {
      // A background line is not a private message: its own handler, never the
      // conversation. A member too old to know the kind ignores it (HomeInbox.dm
      // only takes 'dm'), so it stays queued at home instead.
      if (event?.type === 'background') this.background.receive(event);
      else this.inbox.dm(event);
    }
  }

  async _probe(controller) {
    try {
      await this.connection.get(this.config.privateUrl, '/api/group/history?room=all&limit=200', controller.signal);
      if (!this._current(controller)) return;
      this.say('info', '内网恢复，切回内网');
      this._cancel();
      this.route = 'private';
      void this._connect();
    } catch (error) {
      if (!this._current(controller)) return;
      if (this._authError(error)) this._failed(controller, error);
      else {
        this.privateProbeAt = Date.now() + this.timing.probe;
        this._later(() => this._probe(controller), this.timing.probe);
      }
    }
  }

  _history(payload) {
    const rows = Array.isArray(payload) ? payload : payload?.messages;
    this.group?.noteHistoryPage(payload);
    if (this.inbox.history(rows)) this.say('info', `基线建立：${this.inbox.baselineCount} 条，只记已见、不回灌`);
  }

  _observe(record, acknowledge) {
    return this.observation.receive(record, acknowledge);
  }

  _request(method, endpoint, body) {
    if (!this.controller || !this.connected) return Promise.reject(Object.assign(new Error('disconnected'), { code: 'disconnected' }));
    return this.connection[method](this._base(), endpoint, this.controller.signal, body,
      { timeoutMs: attachmentTimeout(this.config.kind, endpoint, body, this.timing.request) });
  }

  // Bound late: the dispatch layer is assembled with the routes (it needs the
  // shared sides manager), after this bridge exists. Until it is bound every
  // message takes the plain path.
  setSideRouter(router) {
    this.delivery.sideRouter = router;
  }

  // The dispatcher that pushes a line into a local window is owned by the agents
  // router, assembled after this bridge — bound late, like setSideRouter.
  setBackgroundDeliver(deliver) { this.background.setDeliver(deliver); }

  requestData(method, endpoint, body, originatingAgent, { signal, timeoutMs, onOpen } = {}) {
    const op = String(method).toLowerCase();
    const controller = new AbortController();
    const requestSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
    const options = { timeoutMs: timeoutMs ?? attachmentTimeout(this.config.kind, endpoint, body, this.timing.data), originatingAgent, onOpen };
    return op === 'get' || op === 'download'
      ? this.connection[op](this._base(), endpoint, requestSignal, options)
      : this.connection[op](this._base(), endpoint, requestSignal, body, options);
  }

  reportGroup(sender, content, reDispatch) {
    return this._request('post', '/api/group/post', { sender, content, reDispatch });
  }

  reportDm(target, content, replyPairId, attachments) {
    return this._request('post', `/api/dm/${encodeURIComponent(target)}/post`,
      { content, ...(this.config.kind === 'mousecrew' && attachments?.length ? { attachments } : {}),
        ...(this.config.kind === 'mousecrew' && replyPairId ? { replyPairId } : {}) });
  }

  recordDmSent(windowId) {
    const window = this.manager.get(windowId);
    if (!window?.workspaceIdentity) return { ok: true, recorded: false, reason: 'mouse_missing' };
    return this.dmSent.record(window.workspaceIdentity.id, window.id);
  }

  // A mousecrew home stores each device's roster separately; an external home
  // takes the bare entries it always did. Read once, cached: the id is stable.
  _deviceId() {
    if (this._device === undefined) {
      try { this._device = this.machineIdentity.read(); }
      catch (error) { this.say('warn', `本机编号读取失败：${error.code || error.message}`); this._device = null; }
    }
    return this._device;
  }

  _orderCard(event) {
    this.observation.orderCard(event);
  }

  async _presence(controller) {
    try {
      const payload = homePresence(this.manager.list(), this.manager.status(), this.manager);
      if (Object.keys(payload.agents).length) await this._request('post', '/api/agents/presence', payload);
      this.presenceFailed = false;
    } catch {
      if (this._current(controller) && !this.presenceFailed) this.say('warn', '状态上报失败，稍后重试');
      this.presenceFailed = true;
    }
    // The roster push is independent of the presence POST: a failed presence
    // report must not skip the roster attempt for this tick.
    if (!this._current(controller)) return;
    await this.rosterPush.push(controller, this.manager.list(), homeRoster);
    await this.prefixes.refresh(controller);
    if (this._current(controller)) this._later(() => this._presence(controller), this.timing.presence);
  }

  // On demand: a line names an order number the table has not read yet.
  refreshPrefixes(prefix) { return this.prefixes.refresh(this.controller, '补读：有单号的前缀表里还没有', prefix); }

  _failed(controller, error) {
    if (!this._current(controller)) return;
    this._cancel();
    this.failures += 1;
    const previousError = this.error;
    this.error = error.code || 'receive_failed';
    if (this.route === 'private' && !this._authError(error)) this._fallback();
    this.retryMs = this._authError(error) ? this.timing.cap
      : Math.min(this.timing.cap, this.timing.retry * 2 ** Math.min(this.failures - 1, 10));
    // Decide the switch to private now: the clamped timer can fire while Date.now() is still a millisecond short of privateProbeAt,
    // and a public reconnect that can still be in flight (one request timeout) when the probe comes due would only be dropped for private.
    let probeDue = false;
    if (this.route === 'public' && !this._authError(error)) {
      const untilProbe = Math.max(0, this.privateProbeAt - Date.now());
      probeDue = untilProbe <= this.retryMs + this.timing.request;
      this.retryMs = Math.min(this.retryMs, untilProbe);
    }
    if (this.failures === 1 || this.failures === 5 || this.failures % 20 === 0
        || (this._authError(error) && this.error !== previousError)) {
      this.say('warn', `${this.error}，第${this.failures}次失败，${this.retryMs}ms后重连`);
    }
    this._later(() => { if (probeDue) this.route = 'private'; return this._connect(); }, this.retryMs);
  }

  _fallback() {
    this.route = 'public';
    this.privateProbeAt = Date.now() + this.timing.probe;
    this.say('warn', '内网不可达，回落公网');
  }

  _authError(error) { return ['token_unreadable', 'unauthorized'].includes(error.code); }
  _base() { return this.route === 'private' ? this.config.privateUrl : this.config.publicUrl; }
  _get(controller, endpoint) { return this.connection.get(this._base(), endpoint, controller.signal); }
  _current(controller) { return this.running && this.controller === controller && !controller.signal.aborted; }

  _later(fn, ms) {
    const timer = setTimeout(() => { this.timers.delete(timer); if (this.running) void fn(); }, ms);
    timer.unref?.();
    this.timers.add(timer);
  }

  _cancel() {
    const wasConnected = this.connected;
    this.connected = false;
    if (wasConnected) this.group?.emit('connection', { connected: false });
    this.group?.noteDisconnect();
    this.controller?.abort();
    this.controller = null;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }
}

module.exports = HomeBridge;
