import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { PoolClient } from 'pg';
import { pool, transaction } from './db.js';
import { Failure } from './security.js';
import { encodedImage, image } from './private-image.js';
import { notify } from './communication.js';
import { correctIn } from './finance.js';
import { decideIn } from './reviews.js';

const number = z.int().min(1).max(2147483647);
const content = z.string().trim().min(3).max(1000);
export const filing = z.strictObject({
  orderId: number,
  reason: z.enum(['service', 'price', 'conduct', 'incident']),
  details: content,
  attempt: z.uuid(),
  images: z.array(encodedImage).max(2).default([]),
});
const plan = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('none') }),
  z.strictObject({ kind: z.literal('reduce'), amount: number }),
  z.strictObject({ kind: z.literal('reinstate') }),
]);
const base = { version: z.int().nonnegative(), attempt: z.uuid(), body: content };
export const command = z.discriminatedUnion('kind', [
  z.strictObject({ ...base, kind: z.literal('ask'), note: content.optional() }),
  z.strictObject({ ...base, kind: z.literal('reply') }),
  z.strictObject({ ...base, kind: z.literal('decide'), note: content.optional(), plan }),
  z.strictObject({ ...base, kind: z.literal('appeal') }),
  z.strictObject({ ...base, kind: z.literal('final'), note: content.optional(), plan }),
]);
type Actor = { id: string; role: string };
type Ticket = {
  id: number;
  order_id: number;
  reporter: string;
  owner_id: string;
  driver_id: string;
  status: string;
  version: number;
  appeal_until: Date | null;
};
const digest = (input: object) => createHash('sha256').update(JSON.stringify(input)).digest('hex');
export async function reviewer(c: PoolClient, actor: string) {
  const access = await c.query(
    `SELECT can_finance,can_manage_accounts FROM accounts WHERE id=$1 AND role='admin'
 AND can_review AND NOT suspended FOR SHARE`,
    [actor],
  );
  if (!access.rowCount) throw new Failure(403, 'forbidden');
  return access.rows[0] as { can_finance: boolean; can_manage_accounts: boolean };
}

export async function create(owner: string, input: z.infer<typeof filing>) {
  const key = digest(input);
  const allowed = await pool.query(
    'SELECT FROM orders WHERE id=$1 AND driver_id IS NOT NULL AND (owner_id=$2 OR driver_id=$2)',
    [input.orderId, owner],
  );
  if (!allowed.rowCount) throw new Failure(404, 'missing');
  const photos = await Promise.all(input.images.map(image));
  return transaction(async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [owner + input.attempt]);
    const saved = (
      await c.query('SELECT id,fingerprint FROM tickets WHERE reporter=$1 AND attempt=$2', [
        owner,
        input.attempt,
      ])
    ).rows[0];
    if (saved) {
      if (saved.fingerprint !== key) throw new Failure(409, 'keyConflict');
      return { id: saved.id };
    }
    const o = (
      await c.query(
        'SELECT status FROM orders WHERE id=$1 AND driver_id IS NOT NULL AND (owner_id=$2 OR driver_id=$2) FOR SHARE',
        [input.orderId, owner],
      )
    ).rows[0];
    if (!o) throw new Failure(404, 'missing');
    const urgent = input.reason === 'incident';
    if (urgent && o.status !== 'assigned') throw new Failure(409, 'incidentClosed');
    const { id } = (
      await c.query(
        `INSERT INTO tickets(order_id,reporter,reason,details,urgent,attempt,fingerprint)
 VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [input.orderId, owner, input.reason, input.details, urgent, input.attempt, key],
      )
    ).rows[0];
    for (const photo of photos)
      await c.query('INSERT INTO ticket_files(ticket_id,jpeg) VALUES($1,$2)', [id, photo]);
    return { id };
  });
}

const summary = `SELECT t.id,t.order_id AS "orderId",t.reason,t.urgent,t.status,t.version,t.updated_at AS "updatedAt",
 t.created_at AS "createdAt",t.appeal_until AS "appealUntil", t.source_version AS "sourceVersion",
 (t.reporter=$1) AS mine, (o.driver_id=$1) AS driver,
 NOT $3 AND t.status IN ('decided','appealed','final') AND t.appeal_until>discipline_now()
 AND NOT EXISTS(SELECT FROM ticket_appeals a JOIN ticket_events d ON d.id=a.decision_id WHERE d.ticket_id=t.id AND a.actor=$1) AS "canAppeal",
 case_settled(t) AS "settled",
 o.execution->>'custody'='driver' AS custody
 FROM tickets t JOIN orders o ON o.id=t.order_id
 WHERE ($2::int IS NULL OR t.id=$2) AND ($3 OR t.reporter=$1 OR
 (t.appeal_until IS NOT NULL AND (o.driver_id=$1 OR o.owner_id=$1)))
 ORDER BY (t.status IN ('open','waiting','appealed')) DESC,t.urgent DESC,t.updated_at DESC,t.id DESC`;
export function list(actor: Actor, id?: number) {
  return transaction(async (c) => {
    const admin = actor.role === 'admin';
    if (admin) await reviewer(c, actor.id);
    const rows = (await c.query(summary, [actor.id, id, admin])).rows;
    if (!id) return rows;
    const t = rows[0];
    if (!t) throw new Failure(404, 'missing');
    const history = await c.query(
      `SELECT e.id,e.kind,e.happened_at AS at,e.body,
 CASE WHEN $3 THEN v.id END AS "violationId",
 CASE WHEN $3 THEN e.plan END AS plan,CASE WHEN $3 THEN f.applied_at END AS "appliedAt",
 CASE WHEN $3 THEN f.correction_id END AS "correctionId",
 CASE WHEN $3 THEN f.account_decision_id END AS "accountDecisionId"
 FROM ticket_events e LEFT JOIN ticket_effects f ON f.decision_id=e.id LEFT JOIN violations v ON v.ticket_decision=e.id
 WHERE e.ticket_id=$1 AND (e.kind IN ('decide','final') OR
 (NOT $3 AND (e.actor=$2 OR ($4 AND e.kind='ask')))) ORDER BY e.version`,
      [id, actor.id, admin, t.mine],
    );
    const result = { ...t, history: history.rows };
    // A later failed delivery has its own source version. Link the first custody transition after this incident.
    if (t.sourceVersion && ['delivery', 'custody'].includes(t.reason)) {
      result.custodyAction = (
        await c.query(
          `SELECT version,command->>'action' AS action,happened_at AS at
 FROM order_events WHERE order_id=$1 AND version>$2 AND actor='admin' AND command->>'action' IN ('resume','handover')
 ORDER BY version LIMIT 1`,
          [t.orderId, t.sourceVersion],
        )
      ).rows[0];
    }
    if (t.mine && !admin) {
      result.details = (await c.query('SELECT details FROM tickets WHERE id=$1', [id])).rows[0].details;
      result.files = (
        await c.query('SELECT id FROM ticket_files WHERE ticket_id=$1 ORDER BY id', [id])
      ).rows.map((f) => f.id);
    }
    if (admin) {
      result.audit = (
        await c.query(
          `SELECT actor,resource,resource_id AS "resourceId",purpose,accessed_at AS at FROM ticket_access WHERE ticket_id=$1 ORDER BY id DESC`,
          [id],
        )
      ).rows;
    }
    return [result];
  });
}

async function lock(c: PoolClient, id: number) {
  const t = (
    await c.query<Ticket>(
      `SELECT t.*,o.driver_id,o.owner_id FROM tickets t JOIN orders o ON o.id=t.order_id WHERE t.id=$1 FOR UPDATE OF t`,
      [id],
    )
  ).rows[0];
  if (!t) throw new Failure(404, 'missing');
  return t;
}
export function act(actor: Actor, id: number, input: z.infer<typeof command>) {
  return transaction(async (c, after) => {
    const t = await lock(c, id);
    const admin = actor.role === 'admin';
    if (admin) await reviewer(c, actor.id);
    else if (actor.id !== t.reporter && (!t.appeal_until || ![t.owner_id, t.driver_id].includes(actor.id)))
      throw new Failure(404, 'missing');
    const key = digest(input);
    const previous = (
      await c.query(
        'SELECT id,fingerprint FROM ticket_events WHERE ticket_id=$1 AND actor=$2 AND attempt=$3',
        [id, actor.id, input.attempt],
      )
    ).rows[0];
    if (previous) {
      if (previous.fingerprint !== key) throw new Failure(409, 'keyConflict');
      return { id: previous.id };
    }
    if (input.kind !== 'appeal' && t.version !== input.version) throw new Failure(409, 'caseChanged');
    const requireState = (ok: boolean) => {
      if (!ok) throw new Failure(409, 'caseChanged');
    };
    const permit = (ok: boolean) => {
      if (!ok) throw new Failure(403, 'forbidden');
    };
    let status: string;
    let effect: object | null = null;
    let appealedDecision: number | undefined;
    switch (input.kind) {
      case 'ask':
        permit(admin);
        requireState(t.status === 'open');
        status = 'waiting';
        break;
      case 'reply':
        permit(t.reporter === actor.id);
        requireState(t.status === 'waiting');
        status = 'open';
        break;
      case 'appeal':
        permit(!admin);
        requireState(['decided', 'appealed', 'final'].includes(t.status));
        const ruling = (
          await c.query("SELECT id,version FROM ticket_events WHERE ticket_id=$1 AND kind='decide'", [id])
        ).rows[0];
        requireState(!!ruling && input.version >= ruling.version && input.version <= t.version);
        appealedDecision = ruling.id;
        if (
          (
            await c.query('SELECT FROM ticket_appeals WHERE decision_id=$1 AND actor=$2', [
              appealedDecision,
              actor.id,
            ])
          ).rowCount
        )
          throw new Failure(409, 'alreadyAppealed');
        if (
          !(await c.query('SELECT FROM tickets WHERE id=$1 AND appeal_until>discipline_now()', [id])).rowCount
        )
          throw new Failure(409, 'appealExpired');
        status = 'appealed';
        break;
      case 'decide':
      case 'final': {
        permit(admin);
        const first = input.kind === 'decide';
        requireState(first ? ['open', 'waiting'].includes(t.status) : t.status === 'appealed');
        status = first ? 'decided' : 'final';
        if (
          !first &&
          input.plan.kind !== 'none' &&
          (
            await c.query(
              'SELECT FROM ticket_effects f JOIN ticket_events e ON f.decision_id=e.id WHERE e.ticket_id=$1',
              [id],
            )
          ).rowCount
        )
          throw new Failure(409, 'priorEffect');
        effect = input.plan;
        if (input.plan.kind === 'reduce') {
          const fee = (
            await c.query(
              'SELECT amount_piasters FROM driver_commissions WHERE order_id=$1 AND driver_id=$2',
              [t.order_id, t.driver_id],
            )
          ).rows[0];
          if (!fee || input.plan.amount > fee.amount_piasters) throw new Failure(409, 'caseAmount');
        }
        if (input.plan.kind === 'reinstate') {
          const account = (
            await c.query("SELECT version FROM accounts WHERE id=$1 AND driver_status='suspended'", [
              t.driver_id,
            ])
          ).rows[0];
          if (!account) throw new Failure(409, 'stale');
          effect = { kind: 'reinstate', accountVersion: account.version };
        }
        break;
      }
    }
    const event = (
      await c.query(
        `INSERT INTO ticket_events(ticket_id,version,actor,kind,body,internal_note,plan,attempt,fingerprint)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
        [
          id,
          t.version + 1,
          actor.id,
          input.kind,
          input.body,
          'note' in input ? input.note : null,
          effect,
          input.attempt,
          key,
        ],
      )
    ).rows[0];
    if (appealedDecision)
      await c.query('INSERT INTO ticket_appeals(decision_id,actor,event_id) VALUES($1,$2,$3)', [
        appealedDecision,
        actor.id,
        event.id,
      ]);
    await c.query(
      `UPDATE tickets SET version=version+1,status=$2,updated_at=clock_timestamp(),
 appeal_until=CASE WHEN $2='decided' THEN discipline_now()+(SELECT appeal_hours FROM discipline_policies ORDER BY version DESC LIMIT 1)*interval '1 hour' ELSE appeal_until END WHERE id=$1`,
      [id, status],
    );
    if (input.kind === 'ask')
      await notify(
        c,
        after,
        t.order_id,
        t.reporter,
        t.reporter === t.driver_id ? 'driver' : 'customer',
        'caseQuestion',
        event.id,
        id,
      );
    if (input.kind === 'decide' || input.kind === 'final') {
      const kind = input.kind === 'decide' ? 'caseDecision' : 'caseFinal';
      await notify(c, after, t.order_id, t.owner_id, 'customer', kind, event.id, id);
      await notify(c, after, t.order_id, t.driver_id, 'driver', kind, event.id, id);
    }
    return { id: event.id };
  });
}

export function apply(actor: string, id: number, decisionId: number) {
  return transaction(async (c) => {
    const t = await lock(c, id);
    const rights = await reviewer(c, actor);
    const decision = (
      await c.query(
        `SELECT * FROM ticket_events WHERE id=$1 AND ticket_id=$2 AND version=$3 AND kind IN ('decide','final')`,
        [decisionId, id, t.version],
      )
    ).rows[0];
    if (!decision || !(await c.query('SELECT FROM tickets t WHERE id=$1 AND case_settled(t)', [id])).rowCount)
      throw new Failure(409, 'caseChanged');
    const plan = decision.plan;
    if (plan.kind === 'none') throw new Failure(409, 'caseChanged');
    if (plan.kind === 'reduce' ? !rights.can_finance : !rights.can_manage_accounts)
      throw new Failure(403, 'forbidden');
    const old = (await c.query('SELECT decision_id FROM ticket_effects WHERE decision_id=$1', [decisionId]))
      .rows[0];
    if (old) return { id: decisionId };
    const reason = 'تنفيذ قرار الشكوى رقم ' + id + ' · قرار ' + decisionId;
    let correction = null,
      account = null;
    if (plan.kind === 'reduce') {
      await c.query('SELECT id FROM accounts WHERE id=$1 FOR UPDATE', [t.driver_id]);
      const fee = (
        await c.query(
          `SELECT amount_piasters+COALESCE((SELECT sum(amount_piasters) FROM finance_corrections WHERE commission_id=$1),0) AS remaining FROM driver_commissions WHERE order_id=$1`,
          [t.order_id],
        )
      ).rows[0];
      if (!fee || Number(fee.remaining) < plan.amount) throw new Failure(409, 'caseAmount');
      correction = (
        await correctIn(c, actor, t.driver_id, {
          attempt: randomUUID(),
          source: 'commission',
          id: t.order_id,
          amount: -plan.amount,
          reason,
        })
      ).id;
    } else {
      account = (
        await decideIn(c, actor, {
          kind: 'driver',
          status: 'approved',
          reason,
          id: t.driver_id,
          version: plan.accountVersion,
        })
      ).decisionId;
    }
    await c.query(
      'INSERT INTO ticket_effects(decision_id,actor,correction_id,account_decision_id) VALUES($1,$2,$3,$4)',
      [decisionId, actor, correction, account],
    );
    return { id: decisionId };
  });
}
