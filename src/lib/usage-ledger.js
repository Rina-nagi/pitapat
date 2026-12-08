// usage-ledger.js — the only writer of the usage_rows table, and its read side.
// One row per model call (numbers and names only — never message text, tool
// payloads, or tokens). Summaries are computed on demand; no per-turn totals are
// stored (a turn is just its rows).

const DAY_MS = 24 * 60 * 60 * 1000;

const GROUPINGS = Object.freeze({
  agent: 'agent',
  model: "COALESCE(model, '（未知型号）')",
  day: "date(ts)",
});

const BILLING_VALUES = Object.freeze(['subscription', 'metered', 'unknown']);

function toIntOrNull(value) {
  return Number.isFinite(value) ? Math.trunc(value) : null;
}

function billingOrUnknown(value) {
  return BILLING_VALUES.includes(value) ? value : 'unknown';
}

class UsageLedger {
  constructor(db) {
    this.db = db;
    this._insert = db.prepare(`
      INSERT INTO usage_rows (
        ts, agent, provider, model,
        input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, reasoning_tokens,
        list_price_usd, turn_id, source, billing, caller
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
  }

  record(row) {
    if (!row || typeof row.agent !== 'string' || !row.agent) {
      throw new TypeError('a usage row needs the agent it belongs to');
    }
    this._insert.run(
      typeof row.ts === 'string' && row.ts ? row.ts : new Date().toISOString(),
      row.agent,
      row.provider ?? null,
      row.model ?? null,
      toIntOrNull(row.input),
      toIntOrNull(row.cacheRead),
      toIntOrNull(row.cacheWrite),
      toIntOrNull(row.output),
      toIntOrNull(row.reasoning),
      Number.isFinite(row.listPriceUsd) ? row.listPriceUsd : null,
      row.turnId ?? null,
      row.source ?? null,
      billingOrUnknown(row.billing),
      typeof row.caller === 'string' && row.caller ? row.caller : null,
    );
  }

  /**
   * Sum the rows in [from, to) — default the last 7 days — grouped by agent,
   * model, or day. A default `to` means "up to this very moment", so it is
   * nudged one millisecond past now: a row written in the same millisecond as
   * the query still counts. An explicit `to` keeps the right-open edge.
   * list_price sums skip rows that have none, and every group says how many
   * rows had none.
   */
  summarize({ from, to, by = 'agent', billing } = {}) {
    const grouping = GROUPINGS[by];
    if (!grouping) throw new RangeError(`unknown grouping: ${String(by)}`);
    if (billing !== undefined && !BILLING_VALUES.includes(billing)) {
      throw new RangeError(`unknown billing: ${String(billing)}`);
    }
    const toMs = Number.isFinite(to) ? to : Date.now() + 1;
    const fromMs = Number.isFinite(from) ? from : toMs - 7 * DAY_MS;
    const rows = this.db.prepare(`
      SELECT ${grouping} AS key,
        COUNT(*) AS calls,
        SUM(input_tokens) AS input,
        SUM(cache_read_tokens) AS cacheRead,
        SUM(cache_write_tokens) AS cacheWrite,
        SUM(output_tokens) AS output,
        SUM(reasoning_tokens) AS reasoning,
        SUM(list_price_usd) AS listPriceUsd,
        SUM(list_price_usd IS NULL) AS withoutListPrice
        ${by === 'agent' ? ', GROUP_CONCAT(DISTINCT provider) AS providers' : ''}
      FROM usage_rows
      WHERE ts >= ? AND ts < ?
      ${billing ? "AND COALESCE(billing, 'unknown') = ?" : ''}
      GROUP BY key
      ORDER BY key
    `).all(...[new Date(fromMs).toISOString(), new Date(toMs).toISOString(), ...(billing ? [billing] : [])]);
    return {
      from: new Date(fromMs).toISOString(),
      to: new Date(toMs).toISOString(),
      by,
      ...(billing ? { billing } : {}),
      groups: rows.map((row) => ({
        key: row.key,
        calls: row.calls,
        input: row.input ?? 0,
        cacheRead: row.cacheRead ?? 0,
        cacheWrite: row.cacheWrite ?? 0,
        output: row.output ?? 0,
        reasoning: row.reasoning ?? 0,
        listPriceUsd: row.listPriceUsd,
        withoutListPrice: row.withoutListPrice,
        ...(by === 'agent' ? { providers: row.providers ? row.providers.split(',').sort() : [] } : {}),
      })),
    };
  }

  /**
   * List individual calls, newest first, one page at a time. The cursor is the
   * last row id from the previous page (`?cursor=<id>` continues with older
   * rows) — keyed on the autoincrement id, never on ts, so rows sharing the
   * same millisecond are neither skipped nor repeated. Rows predating the
   * billing/caller columns read as 'unknown' / no caller.
   */
  listRows({ from, to, agent, billing, cursor, limit = 50 } = {}) {
    if (billing !== undefined && !BILLING_VALUES.includes(billing)) {
      throw new RangeError(`unknown billing: ${String(billing)}`);
    }
    const toMs = Number.isFinite(to) ? to : Date.now() + 1;
    const fromMs = Number.isFinite(from) ? from : toMs - 7 * DAY_MS;
    const clauses = ['ts >= ?', 'ts < ?'];
    const params = [new Date(fromMs).toISOString(), new Date(toMs).toISOString()];
    if (agent) { clauses.push('agent = ?'); params.push(agent); }
    if (billing) { clauses.push("COALESCE(billing, 'unknown') = ?"); params.push(billing); }
    if (Number.isInteger(cursor)) { clauses.push('id < ?'); params.push(cursor); }
    const rows = this.db.prepare(`
      SELECT id, ts, agent, provider, model, billing, caller,
        input_tokens AS input, cache_read_tokens AS cacheRead, cache_write_tokens AS cacheWrite,
        output_tokens AS output, reasoning_tokens AS reasoning, list_price_usd AS listPriceUsd
      FROM usage_rows
      WHERE ${clauses.join(' AND ')}
      ORDER BY id DESC
      LIMIT ?
    `).all(...params, limit + 1);
    const page = rows.slice(0, limit);
    return {
      rows: page.map((row) => ({
        ts: row.ts,
        agent: row.agent,
        provider: row.provider,
        model: row.model,
        billing: billingOrUnknown(row.billing),
        caller: row.caller,
        input: row.input,
        cacheRead: row.cacheRead,
        cacheWrite: row.cacheWrite,
        output: row.output,
        reasoning: row.reasoning,
        listPriceUsd: row.listPriceUsd,
      })),
      nextCursor: rows.length > limit ? page[page.length - 1].id : null,
    };
  }
}

module.exports = { UsageLedger, USAGE_GROUPINGS: Object.keys(GROUPINGS), USAGE_BILLINGS: BILLING_VALUES };
