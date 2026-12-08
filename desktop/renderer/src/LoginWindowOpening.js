import { loginCopy } from './login-text.js';
import { createLoginOpeningReader } from './loginOpeningReader.js';

export const openingDefaults = () => ({ openingStatus: 'idle', openingOptions: null, openingProjects: [], openingProjectWritable: false, openingError: '', windowKind: 'main', topicMode: 'new', topicChoice: '', topic: '', topicProject: '', creatingProject: false, topicFilter: '', resuming: false, openingExisting: null });

export default class LoginWindowOpening {
  constructor(flow, onResumeSideWindow) {
    this.flow = flow;
    this.onResumeSideWindow = onResumeSideWindow;
    this.version = 0;
    this.workspaceId = '';
    this.pending = null;
    this.reader = createLoginOpeningReader(flow);
    this.reader.subscribe(view => { if (view) flow.update(view); });
  }
  active() { return !!this.flow.workspace() && !this.flow.lockedMouse() && !this.flow.state.windowId && !this.flow.reloginWindowId; }
  reset() {
    this.version++;
    this.workspaceId = '';
    this.pending = null;
    this.reader.reset();
    this.flow.update(openingDefaults());
  }
  load() {
    if (!this.active()) return Promise.resolve();
    const flow = this.flow, workspaceId = flow.state.workspaceId;
    if (this.workspaceId === workspaceId) return this.pending || Promise.resolve();
    this.reset();
    this.workspaceId = workspaceId;
    this.pending = this.reader.read(workspaceId);
    return this.pending;
  }
  invalidateRead() {
    if (this.flow.state.openingStatus !== 'loading') return;
    this.version++;
    this.pending = null;
    this.reader.reset();
    this.flow.update({ openingStatus: 'failed', openingError: loginCopy.openingFailed });
  }
  retry() { this.reset(); return this.load(); }
  set(field, value) {
    const flow = this.flow, s = flow.state;
    if (s.busy || s.resuming || s.openingStatus !== 'ready') return;
    if (field === 'windowKind' && !s.openingOptions.canOpen[value]?.ok) return;
    if (field === 'topicMode' && value === 'existing' && !s.openingOptions.threads.length) return;
    flow.update({ [field]: value, error: '' });
    this.lookUpExisting();
  }
  lookUpExisting() {
    const found = this.flow.state.openingExisting, topic = this.topic();
    if (!this.isSide() || !topic || this.newTopic() || found?.topic === topic) return;
    this.reader.existing(this.flow.state.workspaceId, topic);
  }
  chooseProject(value) {
    if (value === 'new-project') { if (this.flow.state.openingProjectWritable) this.set('creatingProject', true); }
    else this.set('topicProject', value);
  }
  createdProject(project) {
    if (!this.flow.state.creatingProject) return;
    const projects = this.flow.state.openingProjects.filter(row => row.id !== project.id);
    this.flow.update({ openingProjects: [...projects, project], topicProject: project.id, creatingProject: false });
  }
  topic() { return this.flow.state.topicMode === 'new' ? this.flow.state.topic.trim() : this.flow.state.topicChoice.slice(7); }
  isSide() { return this.active() && this.flow.state.openingStatus === 'ready' && this.flow.state.windowKind === 'side'; }
  existingLookup() { const found = this.flow.state.openingExisting; return this.isSide() && !this.newTopic() && found?.topic === this.topic() ? found : null; }
  existing() { return this.existingLookup()?.side || null; }
  newTopic() { return this.isSide() && !!this.topic() && !this.flow.state.openingOptions.threads.some(row => row.name === this.topic()); }
  problem() {
    if (!this.active()) return '';
    const s = this.flow.state;
    if (s.openingStatus === 'legacy') return '';
    if (s.openingStatus === 'failed') return s.openingError;
    if (s.openingStatus !== 'ready') return loginCopy.openingReading;
    const gate = s.openingOptions.canOpen[s.windowKind];
    if (!gate.ok) return gate.error;
    if (this.isSide() && !this.topic()) return loginCopy.topicRequired;
    if (this.isSide() && !this.newTopic() && this.existingLookup()?.status !== 'ready') return loginCopy.openingReading;
    return '';
  }
  payload() {
    return this.isSide() ? { topic: this.topic(), ...(this.newTopic() && this.flow.state.topicProject ? { project: this.flow.state.topicProject } : {}) } : {};
  }
  async goToExisting() {
    const flow = this.flow, target = this.existing();
    if (!target || flow.state.resuming) return;
    const version = this.version;
    flow.update({ resuming: true, error: '' });
    try {
      if (target.collected) await this.onResumeSideWindow(target.id);
      if (!flow.disposed && version === this.version) flow.onCompleted(target.id);
    } catch (error) {
      if (version === this.version) flow.update({ error: error.message || loginCopy.resumeFailed });
    } finally { if (version === this.version) flow.update({ resuming: false }); }
  }
}
