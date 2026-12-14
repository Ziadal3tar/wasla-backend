import { Client } from 'pg';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { copyFile, readFile, rename, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { external } from './document-keys.js';
import { backup, verifyArchive, type Store } from './backup.js';

export async function scheduled(store: Store, interval: number, mirror?: string, now = Date.now()) {
  if (!Number.isSafeInteger(interval) || interval < 60000) throw Error('interval');
  const dir = external(store.backups, external(store.keys));
  const status = join(dir, 'schedule.json');
  if (!['localhost', '127.0.0.1'].includes(new URL(store.url).hostname))
    throw Error('local database required');
  const db = new Client({ connectionString: store.url });
  await db.connect();
  try {
    if (!(await db.query('SELECT pg_try_advisory_lock(739020) held')).rows[0].held) return 'busy';
    let last = 0;
    try {
      last = JSON.parse(await readFile(status, 'utf8')).success || 0;
    } catch {}
    if (last <= now && now - last < interval) return 'early';
    const save = async (ok: boolean) => {
      const temp = status + '.' + randomUUID();
      await writeFile(temp, JSON.stringify({ ok, success: ok ? now : last, attempt: now }), {
        flag: 'wx',
        mode: 0o600,
      });
      await rename(temp, status);
    };
    try {
      const file = 'scheduled-' + now + '-' + randomUUID() + '.wbackup';
      const target = mirror ? external(external(mirror, dir), external(store.keys)) : null;
      const result = await backup(store, file);
      if (target) {
        await copyFile(join(dir, file), join(target, file), constants.COPYFILE_EXCL);
        const verified = await verifyArchive({ ...store, backups: target }, file);
        if (verified.sha256 !== result.sha256) throw Error();
      }
      await save(true);
      return 'verified';
    } catch {
      await save(false);
      throw Error('schedule failed');
    }
  } finally {
    await db.end();
  }
}
