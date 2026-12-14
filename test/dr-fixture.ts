import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { provision } from '../src/document-keys.js';
import { sandbox } from './sandbox.js';

export async function lab() {
  const dir = mkdtempSync(join(tmpdir(), 'wasla-dr-'));
  const keys = join(dir, 'keys'),
    backups = join(dir, 'archives');
  mkdirSync(backups);
  process.env.WASLA_KEY_DIR = keys;
  process.env.WASLA_DR_TEST = '1';
  process.env.WASLA_BACKUP_DIR = backups;
  provision(keys, 'backup', 1);
  provision(keys, 'identity', 1);
  const db = await sandbox();
  const store = { keys, backups, url: process.env.DATABASE_URL! };
  const scratch = new Set<string>();
  function restored(name: string) {
    if (!/^wasla_restore_[a-f0-9]{24}$/.test(name)) throw Error('not a drill database');
    scratch.add(name);
    const u = new URL(store.url);
    u.pathname = '/' + name;
    return u.href;
  }
  return {
    db,
    store,
    restored,
    async close() {
      try {
        for (const name of scratch) await db.pool.query('DROP DATABASE ' + name);
      } finally {
        await db.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}
