import { apiUrl } from './phoneApiRoute.js';

const fileRoute = (kind, location, path) => `/api/files/${kind}?${new URLSearchParams({ location, path })}`;
const projectRoot = '/api/project-tree/projects';
const documentRoute = (project, file) => `${projectRoot}/${encodeURIComponent(project)}/documents/${encodeURIComponent(file)}`;
const expired = () => Object.assign(new Error('设备连接已改变，请重试。'), { name: 'AbortError' });

export function createDeviceClient(source, deviceId, fetcher = (...args) => fetch(...args)) {
  if (typeof deviceId !== 'string' || !deviceId || !source.devices().some(device => device.id === deviceId)) throw new Error('请求必须指定设备。');
  const web = source.kind === 'web';
  const redact = (value, token) => typeof value === 'string' && token ? value.split(token).join('[已隐藏]').split(encodeURIComponent(token)).join('[已隐藏]') : value;
  let connectionPromise, generation = 0, disposed = false;
  let device = source.devices().find(value => value.id === deviceId);
  const listeners = new Set();
  const invalidateConnection = () => { generation++; connectionPromise = null; };
  const unsubscribe = source.subscribe(() => {
    const next = source.devices().find(value => value.id === deviceId);
    if (next === device) return;
    device = next; invalidateConnection();
    for (const listener of listeners) listener(device);
  });
  const connection = () => {
    if (disposed || !device || !['ready', 'connecting'].includes(device.state)) return Promise.reject(expired());
    if (!connectionPromise) {
      const started = generation;
      const pending = Promise.resolve().then(() => source.connection(deviceId)).then(value => {
        if (disposed || started !== generation) throw expired();
        let url;
        try { url = new URL(value.baseUrl); } catch (error) { throw web ? new Error('Connection address is invalid.') : error; }
        const allowed = web
          ? source.origin === globalThis.location?.origin && url.origin === device.baseUrl && (deviceId === 'home' ? url.origin === source.origin && ['https:', 'http:'].includes(url.protocol) : url.protocol === 'https:') && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash
          : url.protocol === 'http:' && url.hostname === '127.0.0.1' && !!url.port;
        if (!allowed || !value.token) throw new Error('Desktop connection is not ready.');
        return { baseUrl: url.origin, token: value.token, phone: web };
      }).catch(error => { if (connectionPromise === pending) connectionPromise = null; throw error; });
      connectionPromise = pending;
    }
    return connectionPromise;
  };
  async function fetchResponse(url, options) {
    if (!web) return fetcher(url, options);
    const config = await connection();
    try {
      const target = new URL(url);
      if (target.origin !== config.baseUrl || target.username || target.password) throw new Error('请求只能发给这台设备。');
      const usedToken = new Headers(options?.headers).get('Authorization')?.replace(/^Bearer /, '');
      if (usedToken && usedToken !== config.token) throw expired();
      const response = await fetcher(url, { ...options, redirect: 'error' });
      if (response.status === 401 && usedToken) source.unauthorized(deviceId, usedToken);
      return response;
    } catch (error) {
      throw Object.assign(new Error(redact(error.message, config.token)), { name: error.name });
    }
  }
  async function request(route, { body, png, ...options } = {}, binary = false, missing = false) {
    if (typeof route !== 'string' || !route.startsWith('/api/')) throw new Error('Invalid API route');
    const started = generation, config = await connection();
    if (disposed || started !== generation) throw expired();
    const response = await fetchResponse(apiUrl(config, route), { ...options, redirect: 'error',
      headers: { Authorization: `Bearer ${config.token}`, ...(png ? { 'Content-Type': 'image/png' } : body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(png ? { body: png } : body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (disposed || started !== generation) throw expired();
    if (missing && response.status === 404) return null;
    let data;
    try { data = await (binary && response.ok ? response.blob() : response.json()); }
    catch (error) { if (response.ok) throw web ? new Error(redact(error.message, config.token)) : error; data = {}; }
    if (disposed || started !== generation) throw expired();
    if (!response.ok) { const error = new Error(web ? redact(data.error || `HTTP ${response.status}`, config.token) : data.error || `HTTP ${response.status}`); error.details = data.details; error.detail = web ? redact(data.detail, config.token) : data.detail; error.suggestion = web ? redact(data.suggestion, config.token) : data.suggestion; error.status = response.status; error.code = data.code; if (typeof data.problem === 'string') error.problem = data.problem; if (typeof data.field === 'string') error.field = data.field; if (typeof data.reason === 'string') error.reason = web ? redact(data.reason, config.token) : data.reason; if (Number.isInteger(data.upstreamStatus)) error.upstreamStatus = data.upstreamStatus; if (response.status === 409 && typeof data.loginId === 'string') error.loginId = data.loginId; if (response.status === 409 && Array.isArray(data.windows)) error.windows = data.windows.filter(item => typeof item?.id === 'string' && typeof item?.name === 'string').map(item => ({ id: item.id, name: item.name })); throw error; }
    return data;
  }
  async function health({ signal } = {}) {
    const started = generation, config = await connection();
    if (disposed || started !== generation) throw expired();
    const response = await fetchResponse(`${config.baseUrl}/healthz`, { method: 'GET', cache: 'no-store', redirect: 'error', signal });
    if (disposed || started !== generation) throw expired();
    if (!response.ok) throw new Error('暂时读不到后台状态，稍后会再试。');
    const data = await response.json();
    if (disposed || started !== generation) throw expired();
    return data;
  }
  const api = (route, options) => request(route, options);
  const fileService = Object.freeze({ deviceId,
    async locations() { return (await api('/api/files/locations', { cache: 'no-store' })).locations; },
    directory(location, path = '') { return api(fileRoute('directory', location, path), { cache: 'no-store' }); },
    file(location, path) { return api(fileRoute('file', location, path), { cache: 'no-store' }); },
    image(location, path, { signal } = {}) { return request(fileRoute('image', location, path), { cache: 'no-store', signal }, true); },
    async preview(location, path, { signal } = {}) {
      const started = generation, config = await connection();
      const link = await request('/api/preview', { method: 'POST', body: { location, path }, signal });
      if (disposed || started !== generation) throw expired();
      let url;
      try { url = new URL(link.url, `${config.baseUrl}/`); } catch { throw new Error('Preview address is invalid.'); }
      if (url.origin !== config.baseUrl || !/^\/preview\/[0-9a-f]{32}$/.test(url.pathname) || url.search || url.hash) throw new Error('Preview address is invalid.');
      return { ...link, url: url.href };
    },
  });
  const projectService = Object.freeze({ deviceId,
    async list() { return (await api(projectRoot, { cache: 'no-store' })).projects; },
    async create(name) { return (await api(projectRoot, { method: 'POST', body: { name } })).project; },
    async read(project, file) { return (await api(documentRoute(project, file), { cache: 'no-store' })).document; },
    async confirm(project, file, contentHash) { return (await api(`${documentRoute(project, file)}/confirm`, { method: 'POST', body: { contentHash } })).document; },
  });
  return Object.freeze({ deviceId, api, health, connection, fetch: fetchResponse, invalidateConnection, fileService, projectService,
    device: () => device,
    revision: () => generation,
    bridge: source.localBridge(deviceId),
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    key: (...parts) => JSON.stringify([deviceId, ...parts]),
    readHomeAttachment: (path, { signal } = {}) => request(`/api/home-group/attachment?path=${encodeURIComponent(path)}`, { cache: 'no-store', signal }, true),
    readGroupNames: () => request('/api/group-names', { cache: 'no-store' }),
    renameGroupName: (group, name) => request('/api/group-names', { method: 'PUT', body: { group, name } }),
    readProfile: () => request('/api/profile', { cache: 'no-store' }),
    readProfileAvatar: () => request('/api/profile/avatar', { cache: 'no-store' }, true, true),
    writeProfileName: name => request('/api/profile/name', { method: 'PUT', body: { name } }),
    writeProfileAvatar: png => request('/api/profile/avatar', { method: 'PUT', png }),
    readWindowAvatar: id => request(`/api/agents/${encodeURIComponent(id)}/avatar`, { cache: 'no-store' }, true, true),
    readAttachment: (id, attachment, group = false) => request(`${group ? '/api/group' : `/api/agent/${encodeURIComponent(id)}`}/attachment?path=${encodeURIComponent(attachment.path)}`, { cache: 'no-store' }, true),
    dispose() { disposed = true; invalidateConnection(); unsubscribe(); listeners.clear(); },
  });
}
