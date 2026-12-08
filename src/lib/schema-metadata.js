function ensure(db) {
  for (const sql of [
    "ALTER TABLE threads ADD COLUMN project TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE threads ADD COLUMN kind TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE threads ADD COLUMN parent TEXT NOT NULL DEFAULT ''",
    'ALTER TABLE threads ADD COLUMN map_item INTEGER',
    "ALTER TABLE threads ADD COLUMN holder TEXT NOT NULL DEFAULT ''",
  ]) { try { db.exec(sql); } catch {} }
  try { db.exec('ALTER TABLE thread_plan ADD COLUMN order_id TEXT'); } catch {}
  try { db.exec('ALTER TABLE work_orders ADD COLUMN thread TEXT'); } catch {}
  try { db.exec('ALTER TABLE work_orders ADD COLUMN brain TEXT'); } catch {}
  try { db.exec('ALTER TABLE work_orders ADD COLUMN delivery_flow TEXT'); } catch {}
}
module.exports={ensure};
