import { it, expect } from 'vitest';
import { Client } from 'pg';
import { tmpdir } from 'node:os';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes, randomUUID, createCipheriv } from 'node:crypto';
import { sandbox } from './sandbox.js';
import { sample } from './identity-fixture.js';
import { keyFiles, decryptDocument } from '../src/document-keys.js';

it('imports synthetic legacy v1, restores schema 015 via CLI under v2 then migrates and authenticates original bytes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wasla-legacy-'));
  const keys = join(dir, 'keys'),
    backups = join(dir, 'archives'),
    file = join(dir, 'synthetic.key');
  const secret = randomBytes(32),
    id = randomUUID(),
    owner = randomUUID();
  await writeFile(file, secret, { flag: 'wx', mode: 0o600 });
  await mkdir(backups);
  const cli = async (...args: string[]) =>
    (
      await promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/dr.ts', ...args], {
        env: { ...process.env, WASLA_KEY_DIR: keys, WASLA_BACKUP_DIR: backups, WASLA_LEGACY_FILE: file },
      })
    ).stdout;
  const bytes = await (
    await import('sharp')
  )
    .default(Buffer.from(await sample(), 'base64'))
    .jpeg()
    .toBuffer();
  const iv = randomBytes(12),
    cipher = createCipheriv('aes-256-gcm', secret, iv);
  cipher.setAAD(Buffer.from([owner, id, 'identity', 1].join(':')));
  const payload = Buffer.concat([iv, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
  let target: string | undefined;
  const db = await sandbox(false, undefined, undefined, async (pool) => {
    await pool.query(
      "INSERT INTO accounts(id,name,password_hash,phone) VALUES($1,'اختبار','unused','01055667788')",
      [owner],
    );
    await pool.query(
      "INSERT INTO identity_documents(id,owner_id,kind,revision,attempt,fingerprint,encrypted) VALUES($1,$2,'identity',1,gen_random_uuid(),$3,$4)",
      [id, owner, randomBytes(32), payload],
    );
    await cli('import-v1');
    await cli('key-add', 'backup', '1');
    const before = JSON.parse(await cli('backup', 'legacy.wbackup'));
    expect(before.migration).toBe(15);
    await cli('key-add', 'identity', '2');
    await cli('key-add', 'backup', '2');
    expect(JSON.parse(await cli('verify', 'legacy.wbackup')).sha256).toBe(before.sha256);
    const after = JSON.parse(await cli('restore', 'legacy.wbackup'));
    expect(after.target).toMatch(/^wasla_restore_[0-9a-f]{24}$/);
    target = after.target;
  });
  try {
    const url = new URL(process.env.DATABASE_URL!);
    url.pathname = '/' + target;
    await promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/migrate.ts'], {
      env: { ...process.env, DATABASE_URL: url.href },
    });
    const c = new Client({ connectionString: url.href });
    await c.connect();
    try {
      const row = (await c.query('SELECT * FROM identity_documents WHERE id=$1', [id])).rows[0];
      expect(row.key_version).toBe(1);
      expect(row.encrypted.equals(payload)).toBe(true);
      expect(decryptDocument(keyFiles(keys, 'identity'), row).equals(bytes)).toBe(true);
    } finally {
      await c.end();
    }
  } finally {
    if (target) await db.pool.query('DROP DATABASE ' + target);
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 60000);
