import { env, transaction } from './db.js';
import { readdir, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
export async function migrate(through?: string) {
  await transaction(async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(734021)');
    await c.query("SELECT set_config('wasla.initial_appeal_hours',$1,true)", [String(env.CASE_APPEAL_HOURS)]);
    await c.query("SELECT set_config('wasla.reminder_seconds',$1,true)", [
      String(env.BOOKING_REMINDER_SECONDS),
    ]);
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
