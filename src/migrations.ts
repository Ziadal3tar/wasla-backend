import { env, transaction, portfolio, tour } from './db.js';
import { readdir, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
async function configure(c: PoolClient) {
  await c.query('SELECT pg_advisory_xact_lock(734021)');
  await c.query("SELECT set_config('wasla.initial_appeal_hours',$1,true)", [String(env.CASE_APPEAL_HOURS)]);
  await c.query("SELECT set_config('wasla.reminder_seconds',$1,true)", [
    String(env.BOOKING_REMINDER_SECONDS),
  ]);
}
// An empty, newly reserved schema needs no per-file existence checks.
// Keep the same ordered SQL and checksums as the incremental migrator.
let bundle: Promise<string> | undefined;
async function buildBundle() {
  const files = (await readdir('migrations')).filter((n) => n.endsWith('.sql')).sort();
  const parts = await Promise.all(
    files.map(async (name) => {
      if (!/^[0-9]+_[a-z0-9_]+\.sql$/.test(name)) throw Error('Invalid migration name');
      const sql = (await readFile('migrations/' + name, 'utf8')).replaceAll('\r\n', '\n');
      const sum = createHash('sha256').update(sql).digest('hex');
      return sql + "\n;\nINSERT INTO migrations VALUES ('" + name + "','" + sum + "');";
    }),
  );
  return 'CREATE TABLE migrations(name text primary key, checksum text not null);\n' + parts.join('\n');
}
export async function migrateFreshTour() {
  if (!portfolio || !tour.getStore()) throw Error('Fresh portfolio only');
  const sql = await (bundle ??= buildBundle().catch((e) => {
    bundle = undefined;
    throw e;
  }));
  await transaction(async (c) => {
    await configure(c);
    await c.query(sql);
  });
}
export async function migrate(through?: string) {
  await transaction(async (c) => {
    await configure(c);
    await c.query('CREATE TABLE IF NOT EXISTS migrations(name text primary key, checksum text not null)');
    for (const name of (await readdir('migrations')).filter((n) => n.endsWith('.sql')).sort()) {
      if (through && name > through) break;
      const sql = (await readFile('migrations/' + name, 'utf8')).replaceAll('\r\n', '\n');
      const sum = createHash('sha256').update(sql).digest('hex');
      const prior = (await c.query('SELECT checksum FROM migrations WHERE name=$1', [name])).rows[0];
      if (prior) {
        if (prior.checksum !== sum) throw Error('Changed migration ' + name);
        continue;
      }
      await c.query(sql);
      await c.query('INSERT INTO migrations VALUES ($1,$2)', [name, sum]);
      console.log('Applied', name);
    }
  });
}
