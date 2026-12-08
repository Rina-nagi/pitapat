'use strict';

const { mentionedOrderSide } = require('./mentioned-order-side');
const orderReferencePattern = require('./order-reference-pattern');

function createAppSideRoutes({ chains, rosterStore, threads, timing, routeToSide, routeMain,
  routeWorkspaceOrder, failMessage, say, setTimer, clearTimer }) {
  function serialize(key, work, failed) {
    const next = (chains.get(key) || Promise.resolve()).then(work);
    const settled = next.catch(failed);
    chains.set(key, settled);
    void settled.finally(() => { if (chains.get(key) === settled) chains.delete(key); });
    return settled;
  }

  function recordFor(context, orderId = null) {
    return { kind: 'group', message: { content: context.content, sender: context.sender,
      ...(orderId ? { orderRef: { id: orderId } } : {}) } };
  }

  async function mentionedSide(parent, context) {
    let timer;
    let expired = false;
    const lookupTimers = new Set();
    const startLookupTimer = (fn, ms) => {
      const handle = setTimer(fn, ms);
      lookupTimers.add(handle);
      return handle;
    };
    const lookup = async () => {
      const prefixes = await threads.projectPrefixes();
      if (expired || !prefixes.length) return null;
      const ids = [...new Set(String(context.content).toUpperCase()
        .match(new RegExp(orderReferencePattern.words(prefixes), 'g')) || [])];
      if (ids.length !== 1) return null;
      return mentionedOrderSide({ orderId: ids[0], workspace: parent.workspace,
        sender: context.sender, threads, getWindows: () => rosterStore.roster, say,
        setTimer: startLookupTimer, clearTimer });
    };
    try {
      return await Promise.race([lookup(), new Promise((_, reject) => {
        timer = setTimer(() => { expired = true; reject(new Error('mention_lookup_timeout')); }, 5000);
      })]);
    } catch {
      say('正文单号查线失败，照旧送当前窗口');
      return null;
    } finally {
      expired = true;
      clearTimer(timer);
      for (const handle of lookupTimers) clearTimer(handle);
    }
  }

  function routeGroup(parentId, enqueue, context = {}) {
    const workspace = rosterStore.roster.find(agent => agent.id === parentId)?.workspace;
    const record = recordFor(context);
    const send = (id, failure, opening) => {
      void Promise.resolve(enqueue(id, failure, opening)).catch(error => {
        say(`群消息递送失败（${error.name}）`);
        context.reportFailure?.({ type: 'fail', error, workspace, sourceId: parentId });
      });
      return true;
    };
    const failed = async error => {
      await failMessage({ record, enqueue: send, reportFailure: context.reportFailure }, {
        type: 'fail', error, step: error?.step || 'resume', code: error?.code,
        destination: error?.destination, workspace, sourceId: parentId,
      });
      return { queued: true };
    };
    return serialize(workspace || parentId, async () => {
      const parent = rosterStore.roster.find(agent => agent.id === parentId);
      if (!parent) throw new Error(`unknown window ${parentId}`);
      const side = context.mouseTarget ? await mentionedSide(parent, context) : parent.side ? parent : null;
      const out = side ? await routeToSide(side, () => false,
        { record, enqueue: send, reportFailure: context.reportFailure, existingSideId: side.id })
        : { type: 'window', id: parentId };
      if (out.type === 'window') send(out.id, null, out.opening);
      else if (out.type !== 'queued') throw new Error('side route failed');
      return { queued: true };
    }, failed);
  }

  function routeSide(_parentId, sideId, enqueue, context = {}) {
    const cfg = rosterStore.roster.find(agent => agent.id === sideId);
    const attempt = timing?.run({ target: sideId })?.at(1) || null;
    const waitStep = attempt?.station('divert_wait');
    const record = recordFor(context, context.orderId);
    const { signal } = context;
    const cancelled = () => signal ? !signal.keep() : false;
    const failed = async error => {
      const failure = {
        type: 'fail', error, step: cfg?.side?.collected === true ? 'resume' : error?.step || 'resume', code: error?.code,
        destination: cfg?.side?.branch || cfg?.side?.parentThread,
        workspace: cfg?.workspace, sourceId: sideId,
      };
      if (signal) return cancelled() ? { expired: true } : { failure };
      const result = await failMessage({ record }, failure);
      return result.id ? result : { ...result, failure };
    };
    return serialize(cfg?.workspace || sideId, async () => {
      waitStep?.({});
      if (!cfg?.side) {
        attempt?.settle({ type: 'fail' });
        return failed(Object.assign(new Error(`unknown side ${sideId}`), { code: 'side_missing' }));
      }
      try {
        const out = await routeToSide(cfg, cancelled,
          { record, enqueue, reportFailure: context.reportFailure, timing: attempt, signal });
        attempt?.settle(out);
        if (out.type === 'queued') return { queued: true };
        if (cancelled()) return { expired: true };
        return out.type === 'window' ? { id: out.id, ...(out.opening ? { opening: out.opening } : {}) }
          : failed(new Error('side route failed'));
      } catch (error) {
        attempt?.settle({ type: 'fail', error });
        return failed(error);
      }
    }, failed);
  }

  function routeOrder(parentId, orderId, enqueue, context = {}) {
    const parent = rosterStore.roster.find(agent => agent.id === parentId);
    const attempt = timing?.run({ target: parentId })?.at(1) || null;
    const waitStep = attempt?.station('divert_wait');
    const record = recordFor(context, orderId);
    const failed = async error => {
      const failure = { type: 'fail', error, step: error?.step || 'order_lookup', code: error?.code,
        destination: error?.destination, workspace: parent?.workspace, sourceId: parentId };
      const result = await failMessage({ record }, failure);
      return result.id ? result : { ...result, failure };
    };
    return serialize(parent?.workspace || parentId, async () => {
      waitStep?.({});
      if (!parent) {
        attempt?.settle({ type: 'fail' });
        return failed(Object.assign(new Error(`unknown window ${parentId}`), { code: 'window_missing' }));
      }
      try {
        const out = await routeMain(record, parentId, () => false,
          { record, enqueue, reportFailure: context.reportFailure, timing: attempt });
        attempt?.settle(out);
        if (out.type === 'queued') return { queued: true };
        if (out.type === 'window') return { id: out.id, ...(out.opening ? { opening: out.opening } : {}) };
        return failed(new Error('order route failed'));
      } catch (error) {
        attempt?.settle({ type: 'fail', error });
        return failed(error);
      }
    }, failed);
  }

  function routeWorkspace(workspaceId, orderId, enqueue, reportOrderFailure, context = {}) {
    const record = recordFor(context, orderId);
    const message = { record, enqueue, reportOrderFailure, reportFailure: context.reportFailure };
    return serialize(workspaceId, async () => {
      try {
        const out = await routeWorkspaceOrder(record, workspaceId, null, () => false, message);
        if (out.type === 'queued') return { queued: true };
        if (out.type === 'window') return { id: out.id, ...(out.opening ? { opening: out.opening } : {}) };
        return { id: null };
      } catch (error) {
        await failMessage(message, { type: 'fail', error, step: error?.step, code: error?.code,
          destination: error?.destination, workspace: workspaceId });
        return { id: null };
      }
    }, () => ({ id: null }));
  }

  return { routeGroup, routeSide, routeOrder, routeWorkspace };
}

module.exports = { createAppSideRoutes };
