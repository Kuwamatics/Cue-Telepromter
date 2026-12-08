// Keeps SomaPrompt's SQLite database safe in Postgres, for hosts whose disk is wiped on every
// restart (for example Render's Free plan). On start the latest copy is downloaded; while running,
// changes are uploaded every few seconds and once more on shutdown. Set DATABASE_URL to turn it on.
import fs from 'node:fs';

export async function openBackup(url, file, log = console.log) {
  if (!url) return null;
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString: url, max: 2, connectionTimeoutMillis: 15000 });
  pool.on('error', (e) => log('Database backup: connection error: ' + e.message));
  // If this fails we must not start with an empty database, or the next upload would erase
  // everyone's accounts. Throwing stops the server; the host restarts it and it tries again.
  await pool.query('CREATE TABLE IF NOT EXISTS somaprompt_store(k TEXT PRIMARY KEY, v BYTEA NOT NULL, updated TIMESTAMPTZ NOT NULL DEFAULT now())');
  const r = await pool.query("SELECT v, updated FROM somaprompt_store WHERE k = 'cue.db'");
  for (const s of ['', '-wal', '-shm']) fs.rmSync(file + s, { force: true });
  if (r.rows[0]) {
    fs.writeFileSync(file, r.rows[0].v);
    log(`Database backup: restored ${(r.rows[0].v.length / 1024).toFixed(0)} KB saved ${r.rows[0].updated.toISOString()}`);
  } else log('Database backup: on (nothing saved yet; starting fresh)');

  let db = null, last = null, busy = null, timer = null;
  const changes = () => db.prepare('SELECT total_changes() AS n').get().n;
  async function save() {
    if (!db) return;
    if (busy) return busy;
    const n = changes();
    if (n === last) return;
    busy = (async () => {
      const tmp = file + '.snap';
      fs.rmSync(tmp, { force: true });
      db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
      const buf = fs.readFileSync(tmp);
      fs.rmSync(tmp, { force: true });
      await pool.query("INSERT INTO somaprompt_store(k, v, updated) VALUES('cue.db', $1, now()) ON CONFLICT (k) DO UPDATE SET v = excluded.v, updated = now()", [buf]);
      last = n;
    })().catch((e) => log('Database backup: upload failed, will retry: ' + e.message)).finally(() => { busy = null; });
    return busy;
  }
  return {
    // Start watching once the schema is ready. Changes made by start-up itself are saved too,
    // so a brand-new database is uploaded straight away.
    watch(d, everyMs = 4000) { db = d; last = r.rows[0] ? changes() : -1; timer = setInterval(save, everyMs); timer.unref(); save(); },
    save,
    async close() { clearInterval(timer); await save(); if (busy) await busy; await pool.end().catch(() => {}); },
  };
}
