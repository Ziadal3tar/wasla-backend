import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { pool, transaction, type AfterCommit } from './db.js';
import { Failure } from './security.js';
import { encodedImage, image } from './private-image.js';

export const events = z.enum([
  'offer',
  'offerChanged',
  'invitation',
  'declined',
  'replyExpired',
  'offerExpired',
  'notChosen',
  'cancelled',
  'reminder',
  'assigned',
  'message',
  'arrive',
  'propose',
  'withdraw',
  'approve',
  'reject',
  'complete',
  'caseQuestion',
  'caseDecision',
  'caseFinal',
  'violation',
  'violationReview',
]);
export type Hint = {
  recipient: string;
  order: number | null;
  event: z.infer<typeof events> | 'sync';
  audience: 'customer' | 'driver';
};
export const changes = new EventEmitter();
// Invalidate other tabs without manufacturing an unread item for the actor.
export function invalidate(after: AfterCommit, order: number, recipient: string, audience: Hint['audience']) {
  after(() => changes.emit('committed', { order, recipient, audience, event: 'sync' } satisfies Hint));
}

export async function notify(
  c: PoolClient,
  after: AfterCommit,
  order: number | null,
  recipient: string,
  audience: 'customer' | 'driver',
  event: z.infer<typeof events>,
  source: number,
  ticket?: number,
  violation?: number,
) {
  await c.query(
    `WITH notice AS (INSERT INTO notifications(order_id,recipient_id,audience,event,source_id,ticket_id,violation_id) VALUES($1,$2,$3,$4,$5,$6,$7)
     RETURNING id,recipient_id,event)
     INSERT INTO push_jobs(device_id,notice_id)
     SELECT d.id,n.id FROM notice n JOIN sessions s ON s.account_id=n.recipient_id
     JOIN push_devices d ON d.session_digest=s.digest
     WHERE s.expires>now() AND n.event=ANY(d.kinds) FOR KEY SHARE OF d`,
    [order, recipient, audience, event, source, ticket, violation],
  );
  after(() => changes.emit('committed', { order, recipient, event, audience } satisfies Hint));
}

const attachment = z.enum(['product', 'invoice']);
export const messageInput = z
  .strictObject({
    attempt: z.uuid(),
    text: z.string().trim().max(1000).default(''),
    image: z.strictObject({ kind: attachment, data: encodedImage }).optional(),
  })
  .refine((m) => !!m.text || !!m.image);
const cursor = z.coerce.number().int().min(1).max(2147483647);
export const pagination = z
  .strictObject({ before: cursor.optional(), after: cursor.optional() })
  .refine((p) => !(p.before && p.after));
export const pageSize = 30;
type Access = { owner_id: string; driver_id: string; kind: string; status: string; actor: string };
export async function participant(digest: string, id: number, c?: PoolClient) {
  const r = await (c ?? pool).query<Access>(
    `SELECT o.owner_id,o.driver_id,o.kind,o.status,a.id AS actor
 FROM orders o JOIN sessions s ON s.digest=$1 JOIN accounts a ON a.id=s.account_id
 WHERE o.id=$2 AND o.offer_id IS NOT NULL AND NOT a.suspended AND a.role='customer'
 AND s.expires>clock_timestamp() AND (a.id=o.owner_id OR (a.id=o.driver_id AND a.driver_status='approved'))`,
    [digest, id],
  );
  if (!r.rowCount) throw new Failure(404, 'missing');
  return r.rows[0];
}
const fields = 'id, sender_id=$2 AS mine,body AS text,attachment,created_at AS "createdAt"';
export async function history(digest: string, id: number, p: z.infer<typeof pagination>) {
  const o = await participant(digest, id);
  const result = await pool.query(
    `SELECT ${fields} FROM order_messages WHERE order_id=$1
 AND ($3::int IS NULL OR id>$3) AND ($4::int IS NULL OR id<$4)
 ORDER BY id ${p.after ? 'ASC' : 'DESC'} LIMIT $5`,
    [id, o.actor, p.after, p.before, pageSize + 1],
  );
  const rows = result.rows.slice(0, pageSize);
  return {
    open: o.status === 'assigned',
    rows: p.after ? rows : rows.reverse(),
    more: result.rows.length > pageSize,
  };
}
export async function picture(digest: string, id: number, message: number) {
  await participant(digest, id);
  const r = await pool.query(
    'SELECT jpeg FROM order_messages WHERE order_id=$1 AND id=$2 AND jpeg IS NOT NULL',
    [id, message],
  );
  if (!r.rowCount) throw new Failure(404, 'missing');
  return r.rows[0].jpeg as Buffer;
}
export async function send(digest: string, id: number, input: z.infer<typeof messageInput>) {
  const access = await participant(digest, id);
  if (
    input.image &&
    (access.kind !== 'shopping' || (input.image.kind === 'invoice' && access.actor !== access.driver_id))
  )
    throw new Failure(403, 'forbidden');
  const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  const jpeg = input.image ? await image(input.image.data) : null;
  return transaction(async (c, after) => {
    // Allocate message ids only AFTER the order lock. A later id cannot commit first on this thread.
    await c.query('SELECT id FROM orders WHERE id=$1 FOR UPDATE', [id]);
    const o = await participant(digest, id, c);
    const existing = (
      await c.query(
        `SELECT ${fields},fingerprint FROM order_messages WHERE order_id=$1 AND sender_id=$2 AND attempt=$3`,
        [id, o.actor, input.attempt],
      )
    ).rows[0];
    if (existing) {
      const { fingerprint: stored, ...row } = existing;
      if (stored !== fingerprint) throw new Failure(409, 'keyConflict');
      return row;
    }
    if (o.status !== 'assigned') throw new Failure(409, 'chatClosed');
    const row = (
      await c.query(
        `INSERT INTO order_messages(order_id,sender_id,attempt,fingerprint,body,attachment,jpeg)
 VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING ${fields}`,
        [id, o.actor, input.attempt, fingerprint, input.text, input.image?.kind, jpeg],
      )
    ).rows[0];
    const customer = o.actor === o.owner_id;
    await notify(
      c,
      after,
      id,
      customer ? o.driver_id : o.owner_id,
      customer ? 'driver' : 'customer',
      'message',
      row.id,
    );
    return row;
  });
}

export async function inbox(user: string, before?: number) {
  // Same snapshot for the bell and the current page. Do not return driver links after suspension.
  const result = await pool.query(
    `WITH visible AS NOT MATERIALIZED (
 SELECT n.id,ticket_id,violation_id,order_id,audience,event,n.created_at,read_at,o.scheduled_at
 FROM notifications n LEFT JOIN orders o ON n.event='reminder' AND o.id=n.order_id WHERE recipient_id=$1
 AND (n.event<>'reminder' OR (o.status='assigned' AND o.scheduled_at>statement_timestamp()))
 AND (audience='customer' OR ticket_id IS NOT NULL OR violation_id IS NOT NULL OR EXISTS(SELECT FROM accounts WHERE id=$1 AND driver_status='approved')))
 SELECT (SELECT count(*)::int FROM visible WHERE read_at IS NULL) AS unread,
 (SELECT ceil(extract(epoch FROM (min(scheduled_at)-statement_timestamp()))*1000)::float8 FROM visible WHERE event='reminder') AS refresh_ms,
 COALESCE((SELECT json_agg(json_strip_nulls(row_to_json(p)) ORDER BY p.id DESC) FROM (
 SELECT id,scheduled_at AS "scheduledAt",violation_id AS "violationId",ticket_id AS "ticketId",order_id AS "orderId",audience,event,created_at AS "createdAt",read_at IS NOT NULL AS read
 FROM visible WHERE ($2::int IS NULL OR id<$2) ORDER BY id DESC LIMIT $3) p),'[]') AS rows`,
    [user, before, pageSize + 1],
  );
  const { rows, unread } = result.rows[0];
  return {
    rows: rows.slice(0, pageSize),
    more: rows.length > pageSize,
    unread,
    refreshAfterMs: result.rows[0].refresh_ms,
  };
}
export async function markRead(user: string, id: number) {
  const r = await pool.query(
    `UPDATE notifications SET read_at=coalesce(read_at,clock_timestamp()) WHERE id=$1 AND recipient_id=$2
     AND (audience='customer' OR ticket_id IS NOT NULL OR violation_id IS NOT NULL OR EXISTS(SELECT FROM accounts WHERE id=$2 AND driver_status='approved'))`,
    [id, user],
  );
  if (!r.rowCount) throw new Failure(404, 'missing');
  return { ok: true };
}
