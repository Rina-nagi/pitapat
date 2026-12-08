// thread-plan-done.js — the "your plan is full" tap on the main thread's owner.
//
// It fires at the two edges where progress flips false → true:
//   * a hand tick completes the last plan item (routes/threads /log check)
//   * the last live order on a building thread lands (routes/orders /transition)
// It judges at the edge, stores nothing, and never reaches into a transaction:
// a failed wake writes one line to stderr and the tick/transition still stands.
// Only a main public thread in 'building' earns the call — branches finish
// with their main, and the caller is never woken by their own tick.

const metadata = require('./thread-metadata');

function createPlanDone({ store, hold, isCancelClose, say = (text) => process.stderr.write(`${text}\n`) }) {
  function full(name) {
    const row = store.thread.get.get(name);
    if (!row || row.space !== 'public' || row.kind !== 'main'
        || row.status !== 'building' || row.archived_at) return null;
    const { progress } = metadata.progress(store, row, isCancelClose);
    if (!progress.total || progress.done !== progress.total) return null;
    return row;
  }

  function call(row, actor) {
    try {
      hold.wakeOwner(
        row.owner,
        `线「${row.name}」的计划都做完了。结题（finish，要快照）还是加下一项？`,
        'plan done',
        actor,
      );
    } catch (error) {
      say(`叫主人没叫成（${row.name}）：${error.message}`);
    }
  }

  /** After a hand tick: wake only when this call made the progress full
   * (`wasFull` is the caller's reading from before the tick landed). */
  function afterManualTick({ thread, wasFull, actor }) {
    if (wasFull) return;
    const row = full(thread.name);
    if (row) call(row, actor);
  }

  /** After an order transition: wake only when this transition flipped the
   * order from not-landed to landed (`wasLanded` is the caller's reading of
   * the pre-transition row) AND it made the main's plan full (`wasFull` is the
   * caller's reading of the main thread before the transition — an order that
   * lands on an already-full main must not wake again). pending_restart
   * already counts as landed — the later closed must not wake a second time. */
  function afterOrderTransition({ order, wasLanded, wasFull, actor }) {
    if (wasLanded) return;
    const row = store.thread.get.get(order.thread);
    if (!row) return;
    if (!metadata.orderLanded(order, isCancelClose)) return;
    if (wasFull) return;
    const landed = full(order.thread);
    if (landed) call(landed, actor);
  }

  return { afterManualTick, afterOrderTransition, full };
}

module.exports = { createPlanDone };
