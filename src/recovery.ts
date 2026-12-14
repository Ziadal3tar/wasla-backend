import { createHash, randomBytes } from 'node:crypto';
import argon2 from 'argon2';
import { z } from 'zod';
import { pool, transaction } from './db.js';
import { Failure, hash } from './security.js';

export const recoveryInput = z
  .string()
  .max(64)
  .transform((value) => value.replace(/[\s-]/g, '').toLowerCase())
  .pipe(z.string().regex(/^[a-f0-9]{32}$/));

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export function generateRecovery() {
  const raw = randomBytes(16).toString('hex');
  return { code: raw.match(/.{4}/g)!.join('-').toUpperCase(), digest: digest(raw) };
}

export async function reset(phone: string, code: string, password: string) {
  const replacement = generateRecovery();
  const passwordHash = await hash(password);
  await transaction(async (c) => {
    const changed = await c.query(
      `UPDATE accounts SET password_hash=$3, recovery_hash=$4
      WHERE phone=$1 AND role='customer' AND recovery_hash=$2 RETURNING id`,
      [phone, digest(code), passwordHash, replacement.digest],
    );
    if (!changed.rowCount) throw new Failure(400, 'recovery');
    await c.query('DELETE FROM sessions WHERE account_id=$1', [changed.rows[0].id]);
  });
  return { recoveryCode: replacement.code };
}

export async function rotate(id: string, session: string, password: string) {
  const row = (
    await pool.query("SELECT password_hash,recovery_hash FROM accounts WHERE id=$1 AND role='customer'", [id])
  ).rows[0];
  if (!row || !(await argon2.verify(row.password_hash, password))) throw new Failure(400, 'password');
  const next = generateRecovery();
  // Recheck session, password and previous code after the expensive verification.
  const changed = await pool.query(
    `UPDATE accounts SET recovery_hash=$2
    WHERE id=$1 AND password_hash=$3 AND recovery_hash IS NOT DISTINCT FROM $4
    AND role='customer' AND NOT suspended AND EXISTS (
      SELECT 1 FROM sessions WHERE digest=$5 AND account_id=$1 AND expires>now()
    )`,
    [id, next.digest, row.password_hash, row.recovery_hash, session],
  );
  if (!changed.rowCount) throw new Failure(409, 'stale');
  return { recoveryCode: next.code };
}
