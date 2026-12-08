class HomeThreadProtocol {
  constructor(kind) {
    this.mousecrew = kind === 'mousecrew';
  }

  branchQuery(thread, owner) {
    const query = new URLSearchParams({ parent: thread, kind: this.mousecrew ? 'branch' : '分支', owner, limit: '1' });
    return `/api/threads?${query}`;
  }

  detailQuery(name) {
    return `/api/threads/${encodeURIComponent(name)}${this.mousecrew ? '' : '?paged=1'}`;
  }

  listQuery(mode, owner, limit = 200) {
    const query = new URLSearchParams({ limit: String(limit), space: this.mousecrew ? 'public' : '公共' });
    if (owner) query.set('owner', owner);
    if (mode === 'open') query.set('status', this.mousecrew ? 'discussing,building' : '讨论中,施工中');
    if (mode === 'main') query.set('kind', this.mousecrew ? 'main' : '主线');
    return `/api/threads?${query}`;
  }

  namesQueries(names) {
    return HomeThreadProtocol.namesQueries(names);
  }

  static namesQueries(names) {
    const paths = [];
    let query = new URLSearchParams();
    for (const name of new Set(names)) {
      const next = new URLSearchParams(query);
      next.append('thread', name);
      if ([...next.keys()].length > 50 || Buffer.byteLength(`/api/threads?${next}`) > 4000) {
        if (!query.size) throw new Error('thread name exceeds the home query limit');
        paths.push(`/api/threads?${query}`);
        query = new URLSearchParams({ thread: name });
        if (Buffer.byteLength(`/api/threads?${query}`) > 4000) throw new Error('thread name exceeds the home query limit');
      } else query = next;
    }
    if (query.size) paths.push(`/api/threads?${query}`);
    return paths;
  }

  branchBody(name, owner, project, parent) {
    return {
      ...(this.mousecrew ? { name } : { thread: name }), owner, goal: '', next: '', prev: '',
      project, kind: this.mousecrew ? 'branch' : '分支', parent, map_item: '', holder: '',
    };
  }

  mainBody(name, owner, project) {
    return {
      ...(this.mousecrew ? { name } : { thread: name }), owner, goal: '', next: '', prev: '', project,
      kind: this.mousecrew ? 'main' : '主线', parent: '', map_item: '', holder: '',
    };
  }

  holderBody(holder) {
    return this.mousecrew ? { field: 'holder', value: holder } : { holder };
  }
}

module.exports = HomeThreadProtocol;
