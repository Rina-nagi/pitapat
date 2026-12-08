'use strict';

const { DatabaseSync, StatementSync } = require('node:sqlite');

function traceReads({ active, accepts, record }) {
  const prepare = DatabaseSync.prototype.prepare, all = StatementSync.prototype.all, get = StatementSync.prototype.get;
  const owners = new WeakMap();
  DatabaseSync.prototype.prepare = function (sql) {
    const statement = prepare.call(this, sql);
    owners.set(statement, this);
    return statement;
  };
  const wrap = (method, original) => function (...params) {
    const result = original.apply(this, params), db = owners.get(this), sql = this.sourceSQL;
    if (active() && db && accepts(db) && /^\s*SELECT\b/i.test(sql)) {
      const count = method === 'all' ? result.length : Number(result !== undefined);
      const explain = () => all.apply(prepare.call(db, 'EXPLAIN QUERY PLAN ' + sql), params).map(row => row.detail);
      record({ db, sql, params, count, explain });
    }
    return result;
  };
  StatementSync.prototype.all = wrap('all', all);
  StatementSync.prototype.get = wrap('get', get);
  return () => {
    DatabaseSync.prototype.prepare = prepare;
    StatementSync.prototype.all = all;
    StatementSync.prototype.get = get;
  };
}

module.exports = traceReads;
