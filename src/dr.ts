import dotenv from 'dotenv';
import { backup, verifyArchive, restore } from './backup.js';
import { mkdirSync } from 'node:fs';
import { provision, external } from './document-keys.js';
dotenv.config({ quiet: true });
const [command, arg, v, ...extra] = process.argv.slice(2);
const store = {
  url: process.env.DATABASE_URL!,
  keys: process.env.WASLA_KEY_DIR!,
  backups: process.env.WASLA_BACKUP_DIR!,
};
try {
  if (extra.length || !store.keys) throw Error();
  if ((command === 'key-add' || command === 'import-v1') && store.backups) {
    mkdirSync(store.keys, { recursive: true, mode: 0o700 });
    external(store.backups, external(store.keys));
  }
  if (command === 'key-add' && (arg === 'identity' || arg === 'backup')) {
    provision(store.keys, arg, Number(v));
    console.log('Activated', arg, Number(v));
  } else if (command === 'import-v1' && process.env.WASLA_LEGACY_FILE && !arg) {
    provision(store.keys, 'identity', 1, process.env.WASLA_LEGACY_FILE);
    console.log('Imported document key v1');
  } else if (arg && !v && command === 'verify') {
    console.log(JSON.stringify(await verifyArchive(store, arg)));
  } else if (arg && !v && (command === 'backup' || command === 'restore')) {
    const { manifest, ...result } = await (command === 'backup' ? backup : restore)(store, arg);
    console.log(
      JSON.stringify({
        ...result,
        migration: manifest.migration,
        tables: Object.keys(manifest.tables).length,
        versions: manifest.versions,
      }),
    );
  } else throw Error();
} catch (error) {
  // Never print child stderr, database errors, URLs, paths or environment.
  const msg = error instanceof Error ? error.message : '';
  const allowed = [
    'archive size',
    'format',
    'invalid archive',
    'invalid key version',
    'key mismatch',
    'incomplete key history',
    'schema version',
    'schema checksum',
    'unexpected version',
    'separate storage required',
    'repository storage forbidden',
    'local database required',
    'pg_dump failed',
    'pg_restore failed',
    'manifest mismatch',
    'sequence drift',
  ];
  console.error(
    'Wasla DR failed:',
    allowed.includes(msg) ? msg : 'check arguments, permissions, keys and archive integrity',
  );
  process.exitCode = 1;
}
