import { Client, type QueryResult } from 'pg';
import { createCipheriv, createDecipheriv, randomBytes, createHash, createHmac } from 'node:crypto';
import { execFile } from 'node:child_process';
import { join, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile, open, link, unlink, stat, readdir } from 'node:fs/promises';
import { decryptDocument, external, keyFiles, type Ring } from './document-keys.js';

// Local single-database archives only. Authenticate the complete buffer before handing SQL to pg_restore.
const limit = 128 * 1024 * 1024;
const magic = Buffer.from('WASLADB1');
const confirmKey = (keys: Ring, n: number) =>
  createHmac('sha256', keys.get(n))
    .update('wasla-document-check:' + n)
    .digest('hex');
const sha = (s: Buffer | string) => createHash('sha256').update(s).digest('hex');
const quote = (s: string) => '"' + s.replaceAll('"', '""') + '"';
export type Store = { keys: string; backups: string; url: string };
function database(url: string) {
  const u = new URL(url);
  if (
    !['postgresql:', 'postgres:'].includes(u.protocol) ||
    !['127.0.0.1', 'localhost'].includes(u.hostname) ||
    u.search ||
    u.hash ||
    !/^\/[a-z0-9_]+$/.test(u.pathname)
  )
    throw Error('local database required');
  return u;
}
function file(store: Store, name: string) {
  if (!/^[a-zA-Z0-9_-]{1,85}\.wbackup$/.test(name)) throw Error('archive name');
  return join(external(store.backups, external(store.keys)), name);
}
async function connect(url: URL) {
  const db = new Client({ connectionString: url.href, connectionTimeoutMillis: 5000 });
  await db.connect();
  return db;
}
function tool(url: URL, program: 'pg_dump' | 'pg_restore', args: string[], input?: Buffer) {
  const path =
    process.env.WASLA_PG_BIN ||
    (process.platform === 'win32' ? join(process.env.LOCALAPPDATA!, 'Wasla-PG-17.12') : '');
  if (path && !isAbsolute(path)) throw Error('absolute PG bin required');
  const exe = join(path, program + (process.platform === 'win32' ? '.exe' : ''));
  // Do not inherit the application's environment or pass connection strings as arguments.
  const env = {
    SystemRoot: process.env.SystemRoot,
    PATH: process.env.PATH,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    PGHOST: url.hostname,
    PGPORT: url.port || '5432',
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGCONNECT_TIMEOUT: '5',
    PGCLIENTENCODING: 'UTF8',
  };
  return new Promise<Buffer>((resolve, reject) => {
    let failed = false;
    const child = execFile(
      exe,
      ['--no-password', '--no-owner', '--no-privileges', '--dbname', url.pathname.slice(1), ...args],
      { env, windowsHide: true, encoding: 'buffer', maxBuffer: limit, timeout: 300000 },
      (err, out) => {
        if (err || failed) reject(Error(program + ' failed'));
        else resolve(out);
      },
    );
    child.stdin!.on('error', () => {
      failed = true;
    });
    child.stdin!.end(input);
  });
}
async function checkMigrations(c: Client) {
  const path = fileURLToPath(new URL('../migrations/', import.meta.url));
  const files = (await readdir(path)).filter((s) => s.endsWith('.sql')).sort();
  const { rows } = await c.query('SELECT name,checksum FROM migrations ORDER BY name');
  if (rows.length < 15 || rows.length > files.length) throw Error('schema version');
  for (const [i, row] of rows.entries()) {
    if (
      row.name !== files[i] ||
      sha((await readFile(join(path, files[i]), 'utf8')).replaceAll('\r\n', '\n')) !== row.checksum
    )
      throw Error('schema checksum');
  }
  return rows.length;
}
async function inspect(c: Client, keys: Ring) {
  await c.query("SET LOCAL timezone='UTC'; SET LOCAL datestyle='ISO, YMD'; SET LOCAL bytea_output='hex'");
  const migration = await checkMigrations(c);
  const tables: Record<string, { rows: number; digest: string }> = {};
  const names = await c.query(
    'SELECT tablename FROM pg_tables WHERE schemaname=\'public\' ORDER BY tablename COLLATE "C"',
  );
  for (const { tablename } of names.rows) {
    const { rows } =
      await c.query(`SELECT count(*)::int AS rows,encode(sha256(convert_to(coalesce(string_agg(h,'' ORDER BY h COLLATE "C"),''),'UTF8')),'hex') AS digest
   FROM (SELECT encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex') h FROM public.${quote(tablename)} t) x`);
    tables[tablename] = rows[0];
  }
  // Sequence changes are not transactional. Check the next insert is safe, not equality across live writes.
  const ids =
    await c.query(`SELECT table_name,column_name,pg_get_serial_sequence(format('%I.%I',table_schema,table_name),column_name) AS seq
 FROM information_schema.columns WHERE table_schema='public' AND is_identity='YES'`);
  for (const { table_name, column_name, seq } of ids.rows) {
    if (!/^public\.[a-z_0-9]+$/.test(seq)) throw Error('identity sequence');
    const valid = await c.query(
      `SELECT last_value+CASE WHEN is_called THEN 1 ELSE 0 END > coalesce((SELECT max(${quote(column_name)}) FROM public.${quote(table_name)}),0) AS ok FROM ${seq}`,
    );
    if (!valid.rows[0].ok) throw Error('sequence drift');
  }
  let last: string | null = null;
  const versions = new Set<number>();
  for (;;) {
    const batch: QueryResult = await c.query(
      `SELECT id,owner_id,kind,revision,encrypted,${migration >= 16 ? 'key_version' : '1 AS key_version'} FROM identity_documents
 WHERE $1::uuid IS NULL OR id>$1 ORDER BY id LIMIT 4`,
      [last],
    );
    if (!batch.rowCount) break;
    for (const row of batch.rows) {
      decryptDocument(keys, row).fill(0);
      versions.add(row.key_version);
      last = row.id;
    }
  }
  const finance = (
    await c.query(
      'SELECT sum(commissions)::text AS commissions,sum(paid)::text AS paid,sum(corrections)::text AS corrections,sum(debt)::text AS debt FROM driver_balances',
    )
  ).rows[0];
  const ordered = [...versions].sort((a, b) => a - b);
  return {
    migration,
    tables,
    finance,
    versions: ordered,
    checks: ordered.map((n) => confirmKey(keys, n)),
    sequences: ids.rowCount,
  };
}
type Manifest = Awaited<ReturnType<typeof inspect>>;
function seal(ring: Ring, manifest: Manifest, dump: Buffer, created: string) {
  if (dump.subarray(0, 5).toString() !== 'PGDMP') throw Error('missing archive');
  const header = Buffer.concat([magic, Buffer.alloc(4), randomBytes(12)]);
  const version = ring.active();
  header.writeUInt32BE(version, 8);
  const cipher = createCipheriv('aes-256-gcm', ring.get(version), header.subarray(12));
  cipher.setAAD(header);
  return Buffer.concat([
    header,
    cipher.update(JSON.stringify({ created, manifest }) + '\n'),
    cipher.update(dump),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
}
async function unpack(path: string, ring: Ring) {
  const info = await stat(path);
  if (!info.isFile() || info.size > limit + 1048576 || info.size < 48) throw Error('archive size');
  const bytes = await readFile(path);
  if (!bytes.subarray(0, 8).equals(magic)) throw Error('format');
  const version = bytes.readUInt32BE(8);
  const decipher = createDecipheriv('aes-256-gcm', ring.get(version), bytes.subarray(12, 24));
  decipher.setAAD(bytes.subarray(0, 24));
  decipher.setAuthTag(bytes.subarray(-16));
  const plain = Buffer.concat([decipher.update(bytes.subarray(24, -16)), decipher.final()]);
  const split = plain.indexOf(10);
  if (split <= 0 || split > 1048576 || plain.subarray(split + 1, split + 6).toString() !== 'PGDMP')
    throw Error('invalid archive');
  const { manifest, created } = JSON.parse(plain.subarray(0, split).toString()) as {
    manifest: Manifest;
    created: string;
  };
  return {
    manifest,
    created,
    version,
    dump: plain.subarray(split + 1),
    bytes: bytes.length,
    sha256: sha(bytes),
  };
}
export async function verifyArchive(store: Store, name: string) {
  const { dump, manifest, ...info } = await unpack(file(store, name), keyFiles(store.keys, 'backup'));
  const docs = keyFiles(store.keys, 'identity');
  for (const [i, v] of manifest.versions.entries())
    if (confirmKey(docs, v) !== manifest.checks[i]) throw Error('key mismatch');
  return { ...info, versions: manifest.versions, migration: manifest.migration };
}
export async function backup(store: Store, name: string) {
  const start = performance.now();
  const path = file(store, name);
  const url = database(store.url);
  const keys = keyFiles(store.keys, 'backup');
  const docs = keyFiles(store.keys, 'identity');
  const db = await connect(url);
  let manifest: Manifest, archive: Buffer;
  try {
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const { snapshot, created } = (
      await db.query('SELECT pg_export_snapshot() AS snapshot, transaction_timestamp() AS created')
    ).rows[0];
    manifest = await inspect(db, docs);
    const dump = await tool(url, 'pg_dump', ['--format=custom', '--snapshot=' + snapshot]);
    archive = seal(keys, manifest, dump, created.toISOString());
    await db.query('COMMIT');
  } finally {
    await db.end();
  }
  const tmp = path + '.' + randomBytes(8).toString('hex') + '.wbackup.part';
  const fh = await open(tmp, 'wx', 0o600);
  try {
    try {
      await fh.writeFile(archive);
      await fh.sync();
    } finally {
      await fh.close();
    }
    const verified = await unpack(tmp, keys);
    if (verified.sha256 !== sha(archive)) throw Error('archive mismatch');
    await link(tmp, path);
    return {
      manifest,
      created: verified.created,
      bytes: archive.length,
      sha256: verified.sha256,
      version: verified.version,
      ms: Math.round(performance.now() - start),
    };
  } finally {
    await unlink(tmp);
  }
}
export async function restore(store: Store, name: string) {
  const start = performance.now();
  const {
    manifest,
    created: capturedAt,
    version,
    bytes,
    dump,
    sha256,
  } = await unpack(file(store, name), keyFiles(store.keys, 'backup'));
  const docs = keyFiles(store.keys, 'identity');
  if (docs.active() < Math.max(1, ...manifest.versions)) throw Error('stale active version');
  const url = database(store.url);
  const target = 'wasla_restore_' + randomBytes(12).toString('hex');
  const root = await connect(url);
  let created = false;
  try {
    await root.query('CREATE DATABASE ' + target + ' TEMPLATE template0');
    created = true;
    await root.query('REVOKE CONNECT ON DATABASE ' + target + ' FROM PUBLIC');
    url.pathname = '/' + target;
    await tool(url, 'pg_restore', ['--single-transaction', '--exit-on-error'], dump);
    const db = await connect(url);
    try {
      await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      const actual = await inspect(db, docs);
      if (JSON.stringify(manifest) !== JSON.stringify(actual)) throw Error('manifest mismatch');
      const sessions = (await db.query('DELETE FROM sessions')).rowCount;
      const shares = (await db.query('DELETE FROM order_shares')).rowCount;
      await db.query('COMMIT');
      return {
        target,
        created: capturedAt,
        bytes,
        version,
        sha256,
        manifest: actual,
        invalidated: { sessions, shares },
        ms: Math.round(performance.now() - start),
      };
    } finally {
      await db.end();
    }
  } catch (err) {
    // The only removable database is the fresh random one created by this call.
    if (created) await root.query('DROP DATABASE ' + target);
    throw err;
  } finally {
    await root.end();
  }
}
