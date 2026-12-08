// 她的资料（名字、头像）在这台设备上怎么读、怎么存、怎么跟上后台那边的改动。
// 桌面：读写都走 Electron 桥，桥推 profile:changed 时重读；本机这台另外在状态轮询里
// 比 HTTP 那份的 version——手机直接写后台时桥不会推， version 变了就照桥的读法重读一次。
// 手机和浏览器：读走 /api/profile 按 avatarRevision 换 blob，写走两个 PUT 口子，
// 存成功当场就是新值，不等下一轮轮询。读和写串在同一条队上，后到的一定看到刚写下去的。
import { useEffect, useRef, useState } from 'react';

export function createCrewProfile({ client, refresh, setNotice, disposeAvatars }) {
  const { bridge } = client;
  const [profile, setProfile] = useState({ name: '', avatar: null });
  const [sidebarState, setSidebarState] = useState(null);
  const revision = useRef(0), queue = useRef(Promise.resolve());
  // generation 只在清理时动：写拿它认「这轮窗还在不在」。revision 在写发起和清理时顶上去：
  // 比写先发的读回来时不许盖掉写下去的。写和写之间不靠 token——它们串在同一条队上、
  // 一笔一笔落，队本身就是顺序。
  const generation = useRef(0);
  const serverVersion = useRef(undefined);
  const avatar = useRef(null);
  if (!avatar.current) avatar.current = { revision: undefined, url: null };

  // 桥读回来的全份：version 记进 ref，轮询拿它跟 HTTP 那份比（⛔ 读 state——loadProfile 是被
  // 一轮只建一次的轮询闭包拿着的，state 永远是第一帧那个）。
  const applyBridgeRead = (data, sidebar) => {
    serverVersion.current = data?.version;
    setProfile(data);
    if (sidebar && !sidebar.ok) throw new Error(sidebar.error.message);
    if (sidebar) setSidebarState(sidebar.value);
  };

  // 桥读只有这一条路：首次进窗、桥推 profile:changed、轮询发现 version 变了，都走它。
  const bridgeRead = () => {
    const mine = revision.current;
    return queue.current.catch(() => {}).then(() => Promise.all([bridge.getProfile(), bridge.getSidebarProfile?.()])).then(([data, sidebar]) => {
      if (mine !== revision.current) return;
      applyBridgeRead(data, sidebar);
    }).catch(error => { if (mine === revision.current) setNotice(error.message); });
  };

  useEffect(() => {
    let disposed = false;
    const read = () => { if (!disposed && bridge) bridgeRead(); };
    read();
    const unsubscribe = bridge?.onProfileChanged?.(read);
    return () => {
      unsubscribe?.(); disposed = true; revision.current++; generation.current++; disposeAvatars();
      if (avatar.current.url) URL.revokeObjectURL(avatar.current.url);
      avatar.current = { revision: undefined, url: null };
    };
  }, [client]);

  const validApiProfile = data => data && typeof data.name === 'string' && typeof data.version === 'string' && (data.avatarRevision === null || typeof data.avatarRevision === 'string');

  const readBatch = async () => {
    const data = await client.readProfile();
    if (!validApiProfile(data)) throw new Error('个人资料暂时读不到，稍后会再试。');
    const changed = data.avatarRevision !== avatar.current.revision;
    const blob = changed && data.avatarRevision !== null ? await client.readProfileAvatar() : null;
    return { data, changed, blob };
  };

  const applyBatch = ({ data, changed, blob }, mine) => {
    // 写成功会把 revision 顶上去：比写先发的读，回来时不许盖掉写下去的这份。
    if (mine !== undefined && mine !== revision.current) return;
    serverVersion.current = data.version;
    // undefined＝这次没读（revision 没变）或读了但没读成：都别动头像这格。revision 不记成已读，
    // 下一轮轮询比出来还会再取——一次网络抖动不该让这张图在这个会话里一直消失。
    if (changed && blob !== undefined) {
      const url = blob ? URL.createObjectURL(blob) : null;
      if (avatar.current.url) URL.revokeObjectURL(avatar.current.url);
      avatar.current = { revision: data.avatarRevision, url };
    }
    setProfile({ ...data, avatar: avatar.current.url });
  };

  const loadProfile = () => {
    if (bridge) {
      // 只有本机这台比：连着别台时 HTTP 那份是那台的、桥这份是本机的，比了每轮都重读。
      if (!bridge.getProfile || client.device()?.kind !== 'local') return;
      refresh('profile', async () => {
        const data = await client.readProfile();
        if (!validApiProfile(data)) throw new Error('个人资料暂时读不到，稍后会再试。');
        return data;
      }, data => { if (data.version !== serverVersion.current) bridgeRead(); });
      return;
    }
    refresh('profile', () => {
      const mine = revision.current;
      return queue.current.catch(() => {}).then(readBatch).then(batch => ({ batch, mine }));
    }, ({ batch, mine }) => applyBatch(batch, mine));
  };

  const fetchAvatarBlob = () => client.readProfileAvatar().catch(() => undefined);

  const applyWrite = async (mine, data, blob) => {
    if (!validApiProfile(data)) throw new Error('个人资料暂时读不到，稍后会再试。');
    if (mine !== generation.current) return;
    // 改名这类不写头像的，按回包的 avatarRevision 对账：跟手上一份一样说明头像没动；
    // 不一样（别的端中间插了一笔）就去把真字节读回来，⛔ 留着旧图配新号。
    if (blob === undefined) {
      if (data.avatarRevision === avatar.current.revision) blob = undefined;
      else if (data.avatarRevision === null) blob = null;
      else blob = await fetchAvatarBlob();
    }
    if (mine !== generation.current) return;
    applyBatch({ data, changed: blob !== undefined, blob });
  };

  // 写只有这一条路：调用的那一刻就排进队，前一笔落了才发这笔；queue.current 同步换到
  // 这一笔，后面来的写和读一定排在它后面。发起就把 revision 顶上去：比它先发的读，
  // 回来时不许盖掉这份写。
  function enqueueWrite(run) {
    revision.current++;
    const pending = queue.current.catch(() => {}).then(run);
    queue.current = pending;
    return pending;
  }

  const saveHttp = (write, blob) => enqueueWrite(async () => applyWrite(generation.current, await write(), blob));

  function saveProfile(method, value) {
    return enqueueWrite(async () => {
      const mine = generation.current;
      const data = await bridge[method](typeof value?.then === 'function' ? await value : value);
      if (mine === generation.current) {
        serverVersion.current = data?.version;
        setProfile(data);
      }
    });
  }
  function saveSidebar(method, value) {
    return enqueueWrite(async () => {
      const mine = generation.current;
      const reply = await bridge[method](typeof value?.then === 'function' ? await value : value);
      if (!reply.ok) throw Object.assign(new Error(reply.error.message), { code: reply.error.code });
      if (mine !== generation.current) return reply.value;
      setSidebarState(reply.value);
      if (reply.value.synced) {
        const data = await bridge.getProfile();
        serverVersion.current = data?.version;
        setProfile(data);
      }
      return reply.value;
    });
  }

  // 字节的读取也排进队里：队序就是调用序，谁先调谁先发。
  const saveAvatarHttp = blob => {
    const bytes = blob.arrayBuffer();
    return saveHttp(async () => client.writeProfileAvatar(new Uint8Array(await bytes)), blob);
  };
  const saveAvatarBridge = blob => {
    const bytes = blob.arrayBuffer();
    return saveProfile('setProfileAvatar', bytes.then(buf => new Uint8Array(buf)));
  };

  return {
    profile, sidebarState, loadProfile,
    saveSidebarName: name => saveSidebar('setSidebarName', name),
    saveSidebarAvatar: blob => saveSidebar('setSidebarAvatar', blob.arrayBuffer().then(buf => new Uint8Array(buf))),
    setProfileSync: synced => saveSidebar('setProfileSync', synced),
    saveProfileName: bridge ? name => saveProfile('setProfileName', name) : name => saveHttp(() => client.writeProfileName(name)),
    saveProfileAvatar: bridge ? saveAvatarBridge : saveAvatarHttp,
  };
}
