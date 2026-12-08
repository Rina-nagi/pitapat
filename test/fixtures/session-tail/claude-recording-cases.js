'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const claudeProjectDirectory = require('../../../kit/import/claudeProjectDirectory');

class ClaudeSeedSession {
  constructor(name, configDir, workDir, version) {
    this.name = name;
    this.workDir = workDir;
    this.version = version;
    this.sessionId = crypto.randomUUID();
    this.file = path.join(
      configDir,
      'projects',
      claudeProjectDirectory(workDir),
      `${this.sessionId}.jsonl`,
    );
    this.rows = [];
    this.ids = new Map();
    this.time = 0;
  }

  timestamp(value) {
    const seconds = value ?? ++this.time;
    return `2026-10-20T00:${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}.000Z`;
  }

  base(key, parent, time) {
    const uuid = crypto.randomUUID();
    this.ids.set(key, uuid);
    return {
      parentUuid: parent ? this.ids.get(parent) : null,
      isSidechain: false,
      userType: 'external',
      entrypoint: 'sdk-cli',
      cwd: this.workDir,
      sessionId: this.sessionId,
      version: this.version,
      uuid,
      timestamp: this.timestamp(time),
    };
  }

  user(key, parent, time) {
    this.rows.push({
      ...this.base(key, parent, time),
      type: 'user',
      message: { role: 'user', content: `MARK-${key}` },
    });
  }

  userText(key, parent, content, time) {
    this.rows.push({
      ...this.base(key, parent, time),
      type: 'user',
      message: { role: 'user', content },
    });
  }

  assistant(key, parent, time) {
    this.assistantText(key, parent, `MARK-${key}`, time);
  }

  assistantText(key, parent, content, time) {
    this.rows.push({
      ...this.base(key, parent, time),
      type: 'assistant',
      message: {
        id: `msg_${key.replaceAll('-', '_')}`,
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        content: [{ type: 'text', text: content }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: {
          input_tokens: 150_000,
          output_tokens: 5,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      },
    });
  }

  syntheticAssistant(key, parent, time) {
    this.rows.push({
      ...this.base(key, parent, time),
      type: 'assistant',
      message: {
        id: `msg_${key.replaceAll('-', '_')}`,
        type: 'message',
        role: 'assistant',
        model: '<synthetic>',
        content: [{ type: 'text', text: 'No response requested.' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      },
    });
  }

  boundary(key, logicalParent, time) {
    this.rows.push({
      ...this.base(key, null, time),
      type: 'system',
      subtype: 'compact_boundary',
      content: 'Conversation compacted',
      isMeta: false,
      level: 'info',
      logicalParentUuid: logicalParent ? this.ids.get(logicalParent) : null,
      compactMetadata: { trigger: 'manual', preTokens: 150_000 },
    });
  }

  summary(key, parent, time) {
    this.rows.push({
      ...this.base(key, parent, time),
      type: 'user',
      isCompactSummary: true,
      isVisibleInTranscriptOnly: true,
      message: {
        role: 'user',
        content: `MARK-${key} This session is being continued from a previous conversation.`,
      },
    });
  }

  lastPrompt(leaf) {
    this.rows.push({
      type: 'last-prompt',
      lastPrompt: `MARK-${leaf}`,
      leafUuid: this.ids.get(leaf),
      sessionId: this.sessionId,
      timestamp: this.timestamp(),
    });
  }

  costState() {
    this.rows.push({ type: 'cost-state' });
  }

  write() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, `${this.rows.map(row => JSON.stringify(row)).join('\n')}\n`, { flag: 'wx' });
    return {
      name: this.name,
      sessionId: this.sessionId,
      sessionFile: this.file,
      probe: `MARK-probe-${this.name}`,
    };
  }
}

function createClaudeSeedCases({ configDir, workDir, version }) {
  const cases = [];
  const create = (name, build) => {
    const session = new ClaudeSeedSession(name, configDir, workDir, version);
    build(session);
    cases.push(session.write());
  };

  create('s1-linear', session => {
    session.user('root', null);
    session.assistant('root-ans', 'root');
    session.user('current', 'root-ans');
    session.assistant('current-ans', 'current');
  });
  create('s2a-branch-abandoned-first', session => {
    session.user('root', null);
    session.assistant('root-ans', 'root');
    session.user('abandoned', 'root-ans');
    session.assistant('abandoned-ans', 'abandoned');
    session.user('current', 'root-ans');
    session.assistant('current-ans', 'current');
  });
  create('s2b-branch-abandoned-last', session => {
    session.user('root', null);
    session.assistant('root-ans', 'root');
    session.user('current', 'root-ans');
    session.assistant('current-ans', 'current');
    session.user('abandoned', 'root-ans');
    session.assistant('abandoned-ans', 'abandoned');
  });
  create('s2c-branch-abandoned-last-older', session => {
    session.user('root', null, 1);
    session.assistant('root-ans', 'root', 2);
    session.user('current', 'root-ans', 10);
    session.assistant('current-ans', 'current', 11);
    session.user('abandoned', 'root-ans', 5);
    session.assistant('abandoned-ans', 'abandoned', 6);
  });
  create('s2d-branch-lastprompt-abandoned', session => {
    session.user('root', null);
    session.assistant('root-ans', 'root');
    session.user('abandoned', 'root-ans');
    session.assistant('abandoned-ans', 'abandoned');
    session.user('current', 'root-ans');
    session.assistant('current-ans', 'current');
    session.lastPrompt('abandoned-ans');
  });
  create('s2e-lastprompt-descendant', session => {
    session.user('root', null);
    session.assistant('root-ans', 'root');
    session.lastPrompt('root-ans');
    session.userText('queued-after-leaf', 'root-ans', 'CONTROLLED-QUEUED-AFTER-LEAF');
    session.assistantText('later-answer', 'queued-after-leaf', 'CONTROLLED-LATER-ANSWER');
    session.costState();
  });
  create('s2f-persisted-synthetic', session => {
    session.user('root', null);
    session.assistant('root-ans', 'root');
    session.userText('interrupted', 'root-ans', '[Request interrupted by user]');
    session.syntheticAssistant('synthetic-no-response', 'interrupted');
    session.userText('next-user', 'synthetic-no-response', 'CONTROLLED-NEXT-USER');
  });
  create('s3-abandoned-compaction-branch', session => {
    session.user('root', null);
    session.assistant('root-ans', 'root');
    session.user('abandoned', 'root-ans');
    session.assistant('abandoned-ans', 'abandoned');
    session.boundary('other-boundary', 'abandoned-ans');
    session.summary('other-summary', 'other-boundary');
    session.user('current', 'root-ans');
    session.assistant('current-ans', 'current');
  });
  create('s4a-full-compaction-logical-null', session => {
    session.user('old-user', null);
    session.assistant('old-ans', 'old-user');
    session.boundary('boundary', null);
    session.summary('summary', 'boundary');
  });
  create('s4b-full-compaction-logical-oldans', session => {
    session.user('old-user', null);
    session.assistant('old-ans', 'old-user');
    session.boundary('boundary', 'old-ans');
    session.summary('summary', 'boundary');
  });
  create('s4c-full-compaction-then-new', session => {
    session.user('old-user', null);
    session.assistant('old-ans', 'old-user');
    session.boundary('boundary', 'old-ans');
    session.summary('summary', 'boundary');
    session.user('new', 'summary');
    session.assistant('new-ans', 'new');
  });
  return cases;
}

module.exports = { createClaudeSeedCases };
