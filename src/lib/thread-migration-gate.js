// The one write door for a refused threads rebuild. When migrate() declines
// this boot (the old table is still serving reads), every write that would
// reach a thread statement gets one answer — 400 migration_pending — before
// a handler ever runs. Reads pass through.
//
// Mounted with a path on each router that touches threads (routes/threads,
// routes/asks): these routers are chained under one app.use, so an unscoped
// gate would also swallow writes on routers mounted after them.
//
// Belongs to: 门口的账 (see src/ARCHITECTURE.md).

function createMigrationGate(store) {
  return (req, res, next) => {
    if (store.threadsMigrationFailed && req.method !== 'GET' && req.method !== 'HEAD') {
      return res.status(400).json({
        error: 'migration_pending',
        detail: '本机线程表迁移失败，这一轮只读；原因看启动日志 🔴 那行，修好重开后台会再迁',
      });
    }
    return next();
  };
}

module.exports = { createMigrationGate };
