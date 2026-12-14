import { randomUUID, createHmac } from 'node:crypto';
import { documents, encryptDocument, decryptDocument, fingerprintKey } from './document-keys.js';
import { z } from 'zod';
import type { PoolClient } from 'pg';
import type { Request } from 'express';
import { env, transaction, pool } from './db.js';
import { Failure, sessionId } from './security.js';
import { encodedImage, image } from './private-image.js';

const keys = documents(env.NODE_ENV);
const kind = z.enum(['identity', 'license']);
export const upload = z.strictObject({
  kind,
  previous: z.uuid().nullable(),
  attempt: z.uuid(),
  data: encodedImage,
});
export const inspect = z.strictObject({ id: z.uuid() });
export const decision = z.discriminatedUnion('action', [
  inspect.extend({ action: z.literal('approve'), reason: z.literal('matched'), validUntil: z.iso.date() }),
  inspect.extend({ action: z.literal('reject'), reason: z.enum(['unclear', 'invalid', 'mismatch']) }),
  inspect.extend({ action: z.literal('revoke'), reason: z.enum(['withdrawn', 'invalid', 'mismatch']) }),
]);
const state = z.enum(['pending', 'verified', 'expired', 'revoked', 'rejected', 'superseded']);
export const documentInfo = z.object({
  id: z.uuid(),
  kind,
  revision: z.int(),
  state,
  submittedAt: z.iso.datetime(),
  decidedAt: z.iso.datetime().nullable(),
  validUntil: z.iso.date().nullable(),
  reason: z.enum(['matched', 'unclear', 'invalid', 'mismatch', 'withdrawn']).nullable(),
});
export const queueQuery = z.strictObject({
  state: z.enum(['pending', 'verified', 'expired', 'revoked', 'rejected']).default('pending'),
  page: z.coerce.number().int().min(1).max(100000).default(1),
});
const columns = `d.id,d.kind,d.revision,d.state,d.submitted_at AS "submittedAt",d.decided_at AS "decidedAt",d.valid_until::text AS "validUntil",d.reason`;

export async function mine(owner: string) {
  return (
    await pool.query(
      `SELECT ${columns} FROM identity_cases d WHERE d.owner_id=$1 ORDER BY d.submitted_at DESC,d.revision DESC,d.id`,
      [owner],
    )
  ).rows;
}
export async function queue(q: z.infer<typeof queueQuery>) {
  const { rows } = await pool.query(
    `SELECT ${columns},a.name AS "accountName" FROM identity_cases d JOIN accounts a ON a.id=d.owner_id
 WHERE d.state=$1 ORDER BY d.submitted_at,d.id LIMIT 21 OFFSET $2`,
    [q.state, (q.page - 1) * 20],
  );
  return { rows: rows.slice(0, 20), more: rows.length > 20 };
}

// Separate from account/driver locks used by execution and offer confirmation.
async function lock(c: PoolClient, owner: string, shared = false) {
  await c.query('SELECT pg_advisory_xact_lock' + (shared ? '_shared' : '') + '(1540,hashtext($1))', [owner]);
}
export async function requireIdentity(c: PoolClient, owner: string) {
  await lock(c, owner, true);
  if ((await c.query('SELECT identity_status($1) AS state', [owner])).rows[0].state !== 'verified')
    throw new Failure(403, 'identity');
}
async function authorize(c: PoolClient, req: Request, review: boolean) {
  const row = (
    await c.query(
      `SELECT a.id,a.driver_status FROM accounts a JOIN sessions s ON s.account_id=a.id
 WHERE s.digest=$1 AND s.expires>clock_timestamp() AND NOT a.suspended AND ${review ? "a.role='admin' AND a.can_identity" : "a.role='customer'"} FOR SHARE OF a,s`,
      [sessionId(req)],
    )
  ).rows[0];
  if (!row) throw new Failure(403, 'forbidden');
  return row;
}
export async function submit(req: Request, input: z.infer<typeof upload>) {
  const jpeg = await image(input.data);
  const { kind, previous, attempt } = input;
  return transaction(async (c) => {
    const { id: owner, driver_status } = await authorize(c, req, false);
    if (kind === 'license' && !driver_status) throw new Failure(403, 'forbidden');
    await lock(c, owner);
    const prior = (
      await c.query(
        'SELECT id,fingerprint,key_version FROM identity_documents WHERE owner_id=$1 AND attempt=$2',
        [owner, attempt],
      )
    ).rows[0];
    const version = prior?.key_version ?? keys.active();
    const fingerprint = createHmac('sha256', fingerprintKey(keys, version))
      .update(JSON.stringify([owner, kind, previous]))
      .update(jpeg)
      .digest();
    if (prior) {
      if (!prior.fingerprint.equals(fingerprint)) throw new Failure(409, 'keyConflict');
      return { id: prior.id };
    }
    const last = (
      await c.query(
        'SELECT id,revision FROM identity_documents WHERE owner_id=$1 AND kind=$2 ORDER BY revision DESC LIMIT 1',
        [owner, kind],
      )
    ).rows[0];
    if ((last?.id ?? null) !== previous) throw new Failure(409, 'documentChanged');
    const id = randomUUID(),
      revision = (last?.revision ?? 0) + 1;
    const bytes = encryptDocument(keys, { owner_id: owner, id, kind, revision, key_version: version }, jpeg);
    await c.query(
      'INSERT INTO identity_documents(id,owner_id,kind,revision,attempt,fingerprint,encrypted,key_version) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
      [id, owner, kind, revision, attempt, fingerprint, bytes, version],
    );
    await c.query(
      "INSERT INTO identity_audit(document_id,actor,action,reason) VALUES($1,$2,'submit','upload')",
      [id, owner],
    );
    return { id };
  });
}
export async function access(req: Request, id: string, review: boolean, ruling?: z.infer<typeof decision>) {
  return transaction(async (c) => {
    const actor = (await authorize(c, req, review)).id;
    const owner = (await c.query('SELECT owner_id FROM identity_documents WHERE id=$1', [id])).rows[0]
      ?.owner_id;
    if (!owner || (!review && owner !== actor)) throw new Failure(404, 'documentMissing');
    await lock(c, owner);
    const doc = (await c.query('SELECT kind,revision,state FROM identity_cases WHERE id=$1', [id])).rows[0];
    if (ruling) {
      if (!review) throw new Failure(403, 'forbidden');
      const until = ruling.action === 'approve' ? ruling.validUntil : null;
      const replay = await c.query(
        `SELECT FROM identity_audit WHERE document_id=$1 AND actor=$2 AND action=$3 AND reason=$4 AND valid_until IS NOT DISTINCT FROM $5::date`,
        [id, actor, ruling.action, ruling.reason, until],
      );
      if (replay.rowCount) return { id };
      if (doc.state !== (ruling.action === 'revoke' ? 'verified' : 'pending'))
        throw new Failure(409, 'documentChanged');
      if (
        !(
          await c.query("SELECT FROM identity_audit WHERE document_id=$1 AND actor=$2 AND action='inspect'", [
            id,
            actor,
          ])
        ).rowCount
      )
        throw new Failure(409, 'inspectFirst');
      if (
        until &&
        !(
          await c.query("SELECT 1 WHERE $1::date >= (identity_now() AT TIME ZONE 'Africa/Cairo')::date", [
            until,
          ])
        ).rowCount
      )
        throw new Failure(400, 'identityDate');
      await c.query(
        'INSERT INTO identity_audit(document_id,actor,action,reason,valid_until) VALUES($1,$2,$3,$4,$5)',
        [id, actor, ruling.action, ruling.reason, until],
      );
      return { id };
    }
    if (!['pending', 'verified'].includes(doc.state)) throw new Failure(409, 'documentChanged');
    const stored = (
      await c.query(
        'SELECT id,owner_id,kind,revision,key_version,encrypted FROM identity_documents WHERE id=$1',
        [id],
      )
    ).rows[0];
    const jpeg = decryptDocument(keys, stored);
    await c.query("INSERT INTO identity_audit(document_id,actor,action,reason) VALUES($1,$2,'inspect',$3)", [
      id,
      actor,
      review ? 'review' : 'owner',
    ]);
    return { data: jpeg.toString('base64') };
  });
}
