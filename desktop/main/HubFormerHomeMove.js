'use strict';

const HubBoardMove = require('./HubBoardMove');
const HubGroupMove = require('./HubGroupMove');
const HubCustodyMove = require('./HubCustodyMove');

const MOVES = Object.freeze({ board: HubBoardMove, group: HubGroupMove, custody: HubCustodyMove });

async function HubFormerHomeMove(hub, id, homeId, generation, category) {
  const record = (status, reason) => hub._record(id, homeId, generation, status, reason, undefined, category);
  if (!hub.selection.formerHome(id)) { record('done', null); return; }
  try {
    const reason = await new MOVES[category](hub, id, homeId, generation).run();
    record('done', reason ?? null);
  } catch (error) {
    if (!hub._active(homeId, generation)) return;
    const reason = [error.backendCode, error.code].find(code => typeof code === 'string' && code) || 'home_unreachable';
    if (record('blocked', reason)) hub.logger(`换家搬迁 ${category} 还没完成：${reason}；旧家原件保留着，稍后再试`);
  }
}

module.exports = HubFormerHomeMove;
