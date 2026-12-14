import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PoolClient } from 'pg';
import { lstatSync } from 'node:fs';
import { external } from './document-keys.js';
import { transaction, pool, production } from './db.js';
import { Failure, hash, password, phone, sessionId, authorized } from './security.js';
import type { Request } from 'express';
export function totp(bytes: Buffer, counter: number) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac('sha1', bytes).update(b).digest();
  return ((digest.readUInt32BE(digest[19] & 15) & 0x7fffffff) % 1000000).toString().padStart(6, '0');
}
function location(id: string) {
  return join(external(process.env.WASLA_MFA_DIR!), id + '.totp');
}
export function seed(bytes: Buffer) {
  const bits = Array.from(bytes, (n) => n.toString(2).padStart(8, '0')).join('');
  return bits
    .match(/.{5}/g)!
    .map((n) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[parseInt(n, 2)])
    .join('');
}
export async function audit(c: PoolClient, id: string, event: string) {
  await c.query('INSERT INTO access_events(account_id,action) VALUES($1,$2)', [id, event]);
}
export async function provisionAdmin(mobile: string, reset?: string) {
  const hashed = reset === undefined ? null : await hash(password.min(15).parse(reset));
  return transaction(async (c) => {
    const row = (
      await c.query("SELECT id,mfa_key FROM accounts WHERE role='admin' AND phone=$1 FOR UPDATE", [
        phone.parse(mobile),
      ])
    ).rows[0];
    if (!row || (!hashed && row.mfa_key)) throw Error('invalid operation');
    const id = randomUUID(),
      key = randomBytes(20);
    writeFileSync(location(id), seed(key), { mode: 0o600, flag: 'wx', flush: true });
    await c.query(
      'UPDATE accounts SET mfa_key=$2,mfa_counter=NULL,password_hash=coalesce($3,password_hash),version=version+1 WHERE id=$1',
      [row.id, id, hashed],
    );
    await c.query('DELETE FROM sessions WHERE account_id=$1', [row.id]);
    await audit(c, row.id, hashed ? 'admin-recovered' : 'mfa-enabled');
    return id;
  });
}
export async function checkFactor(
  c: PoolClient,
  user: { id: string; role: string; mfa_key: string | null; mfa_counter: string | null },
  code?: string,
) {
  if (user.role !== 'admin' || (!production && !user.mfa_key)) return false;
  if (!user.mfa_key) throw new Failure(403, 'enroll');
  if (!code) throw new Failure(403, 'factor');
  let secret: string;
  try {
    const file = location(user.mfa_key);
    const meta = lstatSync(file);
    if (!meta.isFile() || meta.size !== 32 || (process.platform !== 'win32' && meta.mode & 0o077))
      throw Error();
    secret = readFileSync(file, 'ascii');
  } catch {
    throw new Failure(503, 'enroll');
  }
  if (!/^[A-Z2-7]{32}$/.test(secret)) throw new Failure(503, 'enroll');
  const bits = Array.from(secret, (x) =>
    'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(x).toString(2).padStart(5, '0'),
  ).join('');
  const bytes = Buffer.from(bits.match(/.{8}/g)!.map((n) => parseInt(n, 2)));
  const counter = Math.floor(Date.now() / 30000);
  const match = [counter, counter - 1, counter + 1].find(
    (n) => n > Number(user.mfa_counter) && timingSafeEqual(Buffer.from(code), Buffer.from(totp(bytes, n))),
  );
  if (!match) throw new Failure(403, 'factor');
  await c.query('UPDATE accounts SET mfa_counter=$2 WHERE id=$1', [user.id, match]);
  return true;
}
export async function devices(req: Request) {
  const user = await authorized(req);
  const rows = (
    await pool.query(
      'SELECT device_id AS id,issued_at AS issued,expires,device,digest=$2 AS current FROM sessions WHERE account_id=$1 AND expires>now() ORDER BY expires DESC',
      [user.id, sessionId(req)],
    )
  ).rows;
  return { rows, phoneEnabled: user.role === 'customer' && !!provider(), verified: user.phoneVerified };
}
export async function revoke(req: Request, id?: string) {
  const u = await authorized(req);
  return transaction(async (c) => {
    await c.query('SELECT id FROM accounts WHERE id=$1 FOR UPDATE', [u.id]);
    const result = await c.query(
      'DELETE FROM sessions WHERE account_id=$1 AND digest<>$2 AND ($3::uuid IS NULL OR device_id=$3)',
      [u.id, sessionId(req), id ?? null],
    );
    if (result.rowCount) await audit(c, u.id, 'revoke-devices');
    return { ok: true };
  });
}
function provider() {
  const url = process.env.PHONE_VERIFY_URL;
  return url && url.startsWith('https://') && process.env.PHONE_VERIFY_TOKEN ? url : null;
}
export async function verifyPhone(req: Request, code?: string) {
  const u = await authorized(req, 'customer'),
    url = provider();
  if (!url) throw new Failure(503, 'provider');
  if (u.phoneVerified) return { ok: true };
  // Reserve the attempt before making an external request. Never hold a DB lock during HTTPS.
  await transaction(async (c) => {
    const action = code ? 'phone-check' : 'phone-send';
    await c.query('SELECT id FROM accounts WHERE id=$1 FOR UPDATE', [u.id]);
    const count = await c.query(
      "SELECT count(*)::int n FROM access_events WHERE account_id=$1 AND action=$2 AND happened_at>now()-interval '15 minutes'",
      [u.id, action],
    );
    if (count.rows[0].n >= (code ? 5 : 3)) throw new Failure(429, 'slow');
    await audit(c, u.id, action);
  });
  let result;
  try {
    const res = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(6000),
      headers: {
        Authorization: 'Bearer ' + process.env.PHONE_VERIFY_TOKEN,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ action: code ? 'check' : 'send', phone: '+2' + u.phone, subject: u.id, code }),
    });
    if (!res.ok) throw Error();
    result = (await res.json()) as { verified?: boolean; sent?: boolean; subject?: string };
  } catch {
    throw new Failure(503, 'provider');
  }
  if (!result || result.subject !== u.id || (code ? result.verified !== true : result.sent !== true))
    throw new Failure(400, 'phoneCode');
  if (code)
    await transaction(async (c) => {
      const r = await c.query(
        'UPDATE accounts SET phone_verified=true WHERE id=$1 AND phone=$2 AND NOT phone_verified AND EXISTS(SELECT FROM sessions WHERE digest=$3 AND expires>now() AND account_id=$1)',
        [u.id, u.phone, sessionId(req)],
      );
      if (r.rowCount) await audit(c, u.id, 'phone-verified');
    });
  return { ok: true };
}
