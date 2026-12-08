'use strict';

function dmLivesAtHome(homeKind, cfg) {
  return homeKind === 'mousecrew' && cfg?.transport === 'local' && !!cfg.homeIdentity?.id;
}

module.exports = dmLivesAtHome;
