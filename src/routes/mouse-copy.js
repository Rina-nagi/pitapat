'use strict';

const express = require('express');
const MouseBodies = require('../lib/mouse-bodies');
const MouseCopy = require('../lib/mouse-copy');
const MAX_CANDIDATE_BYTES = 64 * 1024;

function createMouseCopyRouter(deps) {
  const { homeBridge, requireToken } = deps;
  const copy = homeBridge ? null : new MouseCopy(deps);
  const router = express.Router();
  const ownDevice = (req, res, device) => {
    if (req.mousecrewAuth.kind !== 'device') return true;
    const bound = req.deviceBindings().find(row => row.id === req.mousecrewAuth.deviceKeyId)?.binding?.device;
    if (device === bound && bound) return true;
    res.status(403).json({ error: '设备钥匙只能拷它自己那台的工作区。' });
    return false;
  };
  const run = action => async (req, res) => {
    try { return await action(req, res); }
    catch (error) {
      if (homeBridge && error.upstreamBody !== undefined) return res.status(error.statusCode).json(error.upstreamBody);
      const status = error.statusCode || (error.code === 'unsupported_endpoint' ? 400 : homeBridge ? 502 : 500);
      return res.status(status).json({ ...(error.code ? { code: error.code } : {}),
        error: error.statusCode ? error.message : homeBridge ? '家里暂时连不上，拷贝没有完成。' : '拷贝记录暂时读写不了。' });
    }
  };
  const forward = async (req, res, device) => {
    if (homeBridge.config.kind !== 'mousecrew') return res.status(409).json({ error: '这台还没有加入 mousecrew 的家。' });
    if (device !== null && device !== homeBridge.rosterDevice()) return res.status(400).json({ error: '成员本机只能拷它自己那台。' });
    const reply = await homeBridge.requestData(req.method, req.originalUrl, req.body);
    return res.status(req.method === 'POST' || reply?.pending === true ? 202 : 200).json(reply);
  };
  router.get('/api/mouse-copy/candidates', requireToken, run((req, res) => {
    const { device, direction } = req.query;
    if (Object.keys(req.query).sort().join(',') !== 'device,direction' || !MouseBodies.validDevice(device)
      || !['to_home', 'to_member'].includes(direction)) return res.status(400).json({ error: '请只提供成员台号 device 和拷贝方向 direction。' });
    if (homeBridge) return forward(req, res, device);
    if (!ownDevice(req, res, device)) return;
    const payload = copy.candidates(device, direction, MAX_CANDIDATE_BYTES);
    return payload === null ? res.status(202).json({ pending: true }) : res.json(payload);
  }));
  router.post('/api/mouse-copy', requireToken, run((req, res) => {
    const { direction, device, mouse, workspace, mode, target } = req.body || {};
    const fields = direction === 'to_home' ? 'device,direction,mode,mouse,target' : 'device,direction,mode,target,workspace';
    if (!req.body || Array.isArray(req.body) || Object.keys(req.body).sort().join(',') !== fields
      || !['to_home', 'to_member'].includes(direction) || !MouseBodies.validDevice(device)
      || (direction === 'to_home' ? !MouseBodies.validMouse(mouse) : typeof workspace !== 'string' || !workspace.trim())
      || !['new', 'overwrite', 'keep_both'].includes(mode)
      || (mode === 'overwrite' ? typeof target !== 'string' || !target.trim() : target !== null)) {
      return res.status(400).json({ error: '请提供 direction、device、mode、target，加 to_home 的 mouse 或 to_member 的 workspace；只有覆盖要填 target，其他为 null。' });
    }
    if (homeBridge) return forward(req, res, device);
    if (!ownDevice(req, res, device)) return;
    return res.status(202).json({ job: copy.start({ direction, device, mode, target,
      mouse: direction === 'to_home' ? mouse : null, workspace: direction === 'to_member' ? workspace : null }) });
  }));
  router.get('/api/mouse-copy/:id', requireToken, run((req, res) => {
    if (homeBridge) return forward(req, res, null);
    const job = copy.read(req.params.id);
    if (!job) return res.status(404).json({ error: '没有这笔拷贝。' });
    if (!ownDevice(req, res, job.device)) return;
    return res.json(job);
  }));
  return router;
}

module.exports = createMouseCopyRouter;
