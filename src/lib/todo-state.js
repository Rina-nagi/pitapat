const { REMINDER_PREFIX } = require('./app-reminder');

const VALID_STATUSES = new Set(['pending', 'in_progress', 'done']);
const CARRIED_PREFIX = '上一窗留下的，先核：';
const TODO_REMINDER = "The TodoList tool has not been updated recently. If you are working on tasks that benefit from progress tracking, consider using TodoList to update task status. Also consider clearing or rewriting the todo list if it has become stale and no longer matches the current work. Only use it if relevant. This is a gentle reminder; ignore it if not applicable. This reminder is an internal signal; it is also shown in the user's status area.";

function todoReminder(todoState, sessionId) {
  const kind = todoState.reminderKind(sessionId);
  if (!kind) return null;
  const list = todoState.read(sessionId).items.map(item => `  [${item.status}] ${item.title}`).join('\n');
  return kind === 'carried'
    ? { position: 'after', text: `${REMINDER_PREFIX}上一窗留下的待办，先核：\n${list}` }
    : { position: 'before', text: `${TODO_REMINDER}\n\nTodo list:\n${list}` };
}

function emptySnapshot(sessionId) {
  return {
    sessionId: sessionId || null,
    items: [],
    updatedAt: null,
    turnsSinceUpdate: 0,
    lastReminderAt: null,
  };
}

function validStoredEntry(entry) {
  return entry && typeof entry === 'object' && !Array.isArray(entry)
    && Array.isArray(entry.items)
    && entry.items.every((item) => (
      item && typeof item === 'object' && !Array.isArray(item)
      && typeof item.title === 'string' && item.title.trim()
      && VALID_STATUSES.has(item.status)
    ));
}

class TodoState {
  constructor({ now = () => new Date() } = {}) {
    this.now = now;
    this.sessions = new Map();
  }

  load(value) {
    this.sessions.clear();
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    for (const [sessionId, entry] of Object.entries(value)) {
      if (!sessionId || !validStoredEntry(entry)) continue;
      const inProgress = entry.items.filter((item) => item.status === 'in_progress').length;
      if (inProgress > 1) continue;
      this.sessions.set(sessionId, {
        items: entry.items.map((item) => ({ title: item.title, status: item.status })),
        updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : null,
        turnsSinceUpdate: Number.isInteger(entry.turnsSinceUpdate) && entry.turnsSinceUpdate >= 0
          ? entry.turnsSinceUpdate
          : 0,
        turnsSinceReminder: Number.isInteger(entry.turnsSinceReminder) && entry.turnsSinceReminder >= 0
          ? entry.turnsSinceReminder
          : 0,
        lastReminderAt: typeof entry.lastReminderAt === 'string' ? entry.lastReminderAt : null,
        carriedFrom: typeof entry.carriedFrom === 'string' && entry.carriedFrom ? entry.carriedFrom : null,
      });
    }
  }

  serialize() {
    return Object.fromEntries([...this.sessions].map(([sessionId, entry]) => [sessionId, {
      items: entry.items.map((item) => ({ ...item })),
      updatedAt: entry.updatedAt,
      turnsSinceUpdate: entry.turnsSinceUpdate,
      turnsSinceReminder: entry.turnsSinceReminder,
      lastReminderAt: entry.lastReminderAt,
      ...(entry.carriedFrom ? { carriedFrom: entry.carriedFrom } : {}),
    }]));
  }

  read(sessionId) {
    if (!sessionId || !this.sessions.has(sessionId)) return emptySnapshot(sessionId);
    const entry = this.sessions.get(sessionId);
    return {
      sessionId,
      items: entry.items.map((item) => ({ ...item })),
      updatedAt: entry.updatedAt,
      turnsSinceUpdate: entry.turnsSinceUpdate,
      lastReminderAt: entry.lastReminderAt,
    };
  }

  replace(sessionId, items) {
    if (typeof sessionId !== 'string' || !sessionId) {
      throw new Error('todo list requires an active session');
    }
    if (!Array.isArray(items)) throw new TypeError('todos must be an array');
    const next = items.map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new TypeError('each todo must be an object');
      }
      if (typeof item.title !== 'string' || !item.title.trim()) {
        throw new TypeError('todo title must be a non-empty string');
      }
      if (!VALID_STATUSES.has(item.status)) {
        throw new TypeError('todo status must be pending, in_progress, or done');
      }
      return { title: item.title, status: item.status };
    });
    if (next.filter((item) => item.status === 'in_progress').length > 1) {
      throw new Error('todo list may contain at most one in_progress item');
    }
    const now = this.now().toISOString();
    this.sessions.set(sessionId, {
      items: next,
      updatedAt: now,
      turnsSinceUpdate: 0,
      turnsSinceReminder: 0,
      lastReminderAt: null,
      carriedFrom: null,
    });
    return this.read(sessionId);
  }

  carryOver(fromSessionId, toSessionId) {
    const entry = this.sessions.get(fromSessionId);
    if (!entry || !toSessionId || this.sessions.has(toSessionId)) return false;
    const items = entry.items.filter((item) => item.status !== 'done').map((item) => ({
      title: item.title.startsWith(CARRIED_PREFIX) ? item.title : `${CARRIED_PREFIX}${item.title}`,
      status: 'pending',
    }));
    if (!items.length) return false;
    this.sessions.set(toSessionId, {
      items,
      updatedAt: entry.updatedAt,
      turnsSinceUpdate: entry.turnsSinceUpdate,
      turnsSinceReminder: 0,
      lastReminderAt: null,
      carriedFrom: fromSessionId,
    });
    return true;
  }

  turnCompleted(sessionId) {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    entry.turnsSinceUpdate++;
    entry.turnsSinceReminder++;
  }

  reminderKind(sessionId) {
    const entry = this.sessions.get(sessionId);
    if (!entry || !entry.items.some(item => item.status !== 'done')) return null;
    if (entry.carriedFrom && !entry.lastReminderAt) return 'carried';
    return entry.turnsSinceUpdate >= 10 && entry.turnsSinceReminder >= 10 ? 'stale' : null;
  }

  markReminded(sessionId) {
    if (!this.reminderKind(sessionId)) return null;
    const entry = this.sessions.get(sessionId);
    entry.turnsSinceReminder = 0;
    entry.lastReminderAt = this.now().toISOString();
    return this.read(sessionId);
  }
}

module.exports = TodoState;
module.exports.todoReminder = todoReminder;
