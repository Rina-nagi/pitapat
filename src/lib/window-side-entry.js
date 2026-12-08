'use strict';

const crypto = require('crypto');
const { runnerKey, runnerNames } = require('./runner-capabilities');
const { buildWindowEntry } = require('./window-entry');
const { windowConfigKeys, windowRowFor } = require('./runners/window-config');
const { homeIdFor } = require('./side-window');
const { sideDisplayName } = require('./side-threads');
const { defaultCompactKind } = require('./window-validation');

  function sideEntry({ space, parent, mouse, template, body, parentThread, branch, brainSelected }) {
    const id = crypto.randomUUID();
    // The visible name remains "mouse · main thread". A different branch
    // under the same main thread is refused during admission, before this
    // stable name could be attached to the wrong work.
    const displayName = sideDisplayName(mouse.displayName, parentThread);
    const next = buildWindowEntry({ workspace: space, body: { ...(body || {}), displayName }, id });
    next.compactKind = body?.compactKind === undefined ? defaultCompactKind({ side: true }) : body.compactKind;
    if (template) {
      // Asking the registry for the template's brain refuses an unregistered name here
      // exactly like a typo; when a brain was picked, every brain's own keys are what the
      // template must not bring over.
      const templateKeys = windowConfigKeys(runnerKey(template.runner));
      const brainKeys = brainSelected
        ? ['runner', 'model', 'effort', 'permissions',
          ...runnerNames().flatMap((name) => windowConfigKeys(name))]
        : templateKeys;
      for (const key of Object.keys(template)) {
        if (['id', 'displayName', 'aliases', 'workspace', 'side', 'pi', 'homeIdentity', 'compactKind', ...brainKeys].includes(key)) continue;
        next[key] = template[key];
      }
      if (!brainSelected) {
        const brainRow = windowRowFor(runnerKey(template.runner), {
          body: template, workDir: next.workDir || space.workDir, id, inherited: true,
        });
        Object.assign(next, brainRow);
        if (brainRow.pi === undefined && next.pi) delete next.pi;
      }
    }
    delete next.wakeItems;
    next.side = {
      ...(parent ? { parent: parent.id } : {}),
      branch,
      parentThread,
      collected: false,
      resume: 'session',
    };
    next.idleShutdown = false; // side-window owns the one-hour idle clock
    if (space.homeIdentity) {
      next.homeIdentity = { id: homeIdFor(space.homeIdentity.id, id), aliases: [displayName] };
    } else delete next.homeIdentity;
    return next;
  }

module.exports = { sideEntry };
