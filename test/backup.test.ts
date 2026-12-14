import { Client } from 'pg';
import { vi, it, expect, afterAll, beforeAll } from 'vitest';
import { readFile, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { verify } from './identity-fixture.js';
import { lab } from './dr-fixture.js';
import { backup, restore, verifyArchive } from '../src/backup.js';
import { provision, keyFiles } from '../src/document-keys.js';

let l: Awaited<ReturnType<typeof lab>>;
const name = 'original.wbackup';
beforeAll(async () => {
  l = await lab();
  const { db, store } = l;
  const admin = request.agent(db.app),
    client = request.agent(db.app);
  const origin = process.env.ORIGIN!;
  await admin.post('/api/auth/login').set('Origin', origin).send(db.admin).expect(200);
  await client
    .post('/api/auth/register')
    .set('Origin', origin)
    .send({ phone: '01055555555', password: crypto.randomUUID() })
    .expect(200);
  await verify(db.pool, client, admin);
  await backup(store, name);
}, 30000);
afterAll(async () => {
  await l?.close();
});
it('authenticates before restore, prevents overwrites, tampering, truncation and unsafe paths', async () => {
  const { store } = l;
  const info = await verifyArchive(store, name);
  expect(info.versions).toEqual([1]);
  const bytes = await readFile(join(store.backups, name));
  expect(bytes.includes('PGDMP')).toBe(false);
  for (const kind of ['identity', 'backup'] as const)
    expect(bytes.includes(keyFiles(store.keys, kind).get(1))).toBe(false);
  await expect(backup(store, name)).rejects.toThrow();
  await expect(restore(store, '../original.wbackup')).rejects.toThrow();
  await expect(backup({ ...store, backups: store.keys }, 'fail.wbackup')).rejects.toThrow();
  for (const [i, bad] of [bytes.subarray(0, bytes.length - 5), Buffer.from(bytes)].entries()) {
    if (i) bad[64] ^= 8;
    const badName = 'bad' + i + '.wbackup';
    await writeFile(join(store.backups, badName), bad);
    await expect(restore(store, badName)).rejects.toThrow();
  }
  expect((await verifyArchive(store, name)).sha256).toBe(info.sha256);
}, 30000);
it('fails closed for missing or incorrect document and backup keys, including a valid unrelated ring', async () => {
  const { store } = l;
  for (const kind of ['identity', 'backup'] as const) {
    const file = join(store.keys, kind + '-v1.key');
    await rename(file, file + '.saved');
    try {
      await expect(restore(store, name)).rejects.toThrow();
      await writeFile(file, randomBytes(32), { mode: 0o600 });
      await expect(restore(store, name)).rejects.toThrow();
    } finally {
      await rename(file + '.saved', file);
    }
    expect(() => provision(store.keys, kind, 1)).toThrow();
  }
  const wrong = join(store.keys, 'wrong');
  provision(wrong, 'identity', 1);
  const { copyFile, chmod } = await import('node:fs/promises');
  for (const suffix of ['key', 'active']) {
    const key = 'backup-v1.' + suffix;
    await copyFile(join(store.keys, key), join(wrong, key));
    await chmod(join(wrong, key), 0o600);
  }
  await expect(verifyArchive({ ...store, keys: wrong }, name)).rejects.toThrow('key mismatch');
  await expect(restore({ ...store, keys: wrong }, name)).rejects.toThrow();
  const wrongBackup = join(store.keys, 'wrong-backup');
  provision(wrongBackup, 'backup', 1);
  await expect(restore({ ...store, keys: wrongBackup }, name)).rejects.toThrow();
}, 30000);
it('rolls back a real COPY error in pg_restore, removes only staging and keeps the source intact', async () => {
  const { db, store } = l;
  const source = (await db.pool.query('SELECT current_database() AS name')).rows[0].name;
  expect(source).toMatch(/^wasla_test_[a-f0-9]+$/);
  await db.pool.query(
    `CREATE TABLE zz_dr_failure(n int CHECK(current_database()='${source}'));INSERT INTO zz_dr_failure VALUES (42)`,
  );
  await backup(store, 'partial.wbackup');
  // Other Vitest workers can create or retire databases on this server concurrently.
  const calls = vi.spyOn(Client.prototype, 'query');
  let target: string | undefined;
  try {
    await expect(restore(store, 'partial.wbackup')).rejects.toThrow('pg_restore failed');
    target = calls.mock.calls
      .map((c) =>
        typeof c[0] === 'string'
          ? /^CREATE DATABASE (wasla_restore_[a-f0-9]{24}) TEMPLATE/.exec(c[0])?.[1]
          : undefined,
      )
      .find(Boolean);
  } finally {
    calls.mockRestore();
  }
  expect(target).toBeDefined();
  expect((await db.pool.query('SELECT FROM pg_database WHERE datname=$1', [target])).rowCount).toBe(0);
  expect((await db.pool.query('SELECT n FROM zz_dr_failure')).rows[0].n).toBe(42);
  expect((await db.pool.query('SELECT count(*)::int AS n FROM identity_documents')).rows[0].n).toBe(1);
}, 30000);

it('serializes scheduled copies, verifies a local mirror and records a failed attempt',async()=>{
 const {scheduled}=await import('../src/schedule.js');
 const {mkdir}=await import('node:fs/promises');
 const mirror=join(l.store.backups,'..','offline');
 await mkdir(mirror);
 const now=Date.now();
 const results=await Promise.all([1,2].map(()=>scheduled(l.store,60000,mirror,now)));
 expect(results.filter(r=>r==='verified')).toHaveLength(1);
 expect(await scheduled(l.store,60000,mirror,now+1)).toBe('early');
 await expect(scheduled(l.store,60000,l.store.keys,now+61000)).rejects.toThrow();
 const state=JSON.parse(await readFile(join(l.store.backups,'schedule.json'),'utf8'));
 expect(state).toMatchObject({ok:false,success:now})
},30000);
