import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { transaction } from './db.js';
import { notify } from './communication.js';
import { reviewer } from './tickets.js';
import { Failure } from './security.js';

const text = z.string().trim().min(3).max(500);
const id = z.int().positive().max(2147483647);
export const rules = z
  .strictObject({
    version: id,
    warningAt: id.max(99),
    stopAt: id.max(100),
    stopHours: id.max(8760),
    windowDays: id.max(3650),
    appealHours: id.max(720),
    reason: text,
  })
  .refine((p) => p.stopAt > p.warningAt);
export const issue = z
  .strictObject({
    attempt: z.uuid(),
    policyVersion: id,
    scope: z.enum(['driver', 'orders']),
    orderId: id.optional(),
    ticketId: id.optional(),
    decisionId: id.optional(),
    target: z.uuid().optional(),
    externalRef: z
      .string()
      .trim()
      .regex(/^[a-zA-Z0-9_-]{3,64}$/)
      .transform((s) => s.toUpperCase())
      .optional(),
    category: z.enum(['conduct', 'safety', 'delay', 'cancellation', 'payment']),
    outcome: z.enum(['proven', 'excused', 'unproven']),
    reason: text,
    evidence: text,
    permanent: z.boolean().default(false),
    pause: z.boolean().default(false),
  })
  .refine(
    (i) =>
      (i.orderId ? !i.target && !i.externalRef : !!i.target && !!i.externalRef && !i.ticketId) &&
      !!i.ticketId === !!i.decisionId &&
      (!(i.permanent || i.pause) || (i.category === 'safety' && i.outcome === 'proven')) &&
      (!i.pause || !!i.orderId),
  );
export const statement = z.strictObject({ reason: text });
export const judgment = z.strictObject({ reason: text, outcome: z.enum(['lift', 'warn', 'uphold']) });

async function operator(c: PoolClient, actor: string) {
  if (!(await reviewer(c, actor)).can_manage_accounts) throw new Failure(403, 'forbidden');
}
const policyFields =
  'version,warning_at AS "warningAt",stop_at AS "stopAt",stop_hours AS "stopHours",window_days AS "windowDays",appeal_hours AS "appealHours",reason';
const current = async (c: PoolClient) =>
  (await c.query('SELECT ' + policyFields + ' FROM discipline_policies ORDER BY version DESC LIMIT 1'))
    .rows[0] as z.infer<typeof rules>;
export function policy(actor: string, input?: z.infer<typeof rules>) {
  return transaction(async (c) => {
    await operator(c, actor);
    if (input) {
      const p = input;
      const inserted = await c.query(
        `INSERT INTO discipline_policies(version,warning_at,stop_at,stop_hours,window_days,appeal_hours,reason,actor)
 SELECT $1::int+1,$2,$3,$4,$5,$6,$7,$8 WHERE $1=(SELECT max(version) FROM discipline_policies)
 ON CONFLICT DO NOTHING`,
        [p.version, p.warningAt, p.stopAt, p.stopHours, p.windowDays, p.appealHours, p.reason, actor],
      );
      if (!inserted.rowCount) throw new Failure(409, 'stale');
    }
    return current(c);
  });
}

export async function record(actor: string, input: z.infer<typeof issue>) {
  const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  return transaction(async (c, after) => {
    await operator(c, actor);
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [actor + input.attempt]);
    const prior = (
      await c.query('SELECT id,fingerprint FROM violations WHERE actor=$1 AND attempt=$2', [
        actor,
        input.attempt,
      ])
    ).rows[0];
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw new Failure(409, 'keyConflict');
      return { id: prior.id };
    }
    let target = input.target;
    const driver = input.scope === 'driver';
    const facts: Record<string, unknown> = {};
    if (input.orderId) {
      // Same order -> target lock order as offer confirmation and execution.
      const o = (
        await c.query(
          `SELECT owner_id,driver_id,kind,status,execution->>'phase' AS phase,
 execution->>'custody' AS custody,execution->>'version' AS version,arrival_at,execution->>'arrivedAt' AS arrived
 FROM orders WHERE id=$1 FOR UPDATE`,
          [input.orderId],
        )
      ).rows[0];
      if (!o) throw new Failure(404, 'missing');
      target = driver ? o.driver_id : o.owner_id;
      if (!target || (input.pause && o.status !== 'assigned')) throw new Failure(409, 'stale');
      Object.assign(facts, {
        service: o.kind,
        phase: o.status === 'awaiting_offers' ? 'awaiting_offers' : o.phase,
        version: o.version,
        custody: o.custody,
        expected: o.arrival_at,
        arrived: o.arrived,
      });
      if (input.ticketId) {
        const ruling = (
          await c.query(
            `SELECT e.id FROM tickets t JOIN ticket_events e ON e.ticket_id=t.id AND e.version=t.version
 WHERE t.id=$1 AND t.order_id=$2 AND case_settled(t) AND e.id=$3 AND e.kind IN ('decide','final')
 AND e.plan->>'kind'='none' AND NOT EXISTS (
 SELECT FROM ticket_effects f JOIN ticket_events previous ON previous.id=f.decision_id WHERE previous.ticket_id=t.id)
 FOR SHARE OF t`,
            [input.ticketId, input.orderId, input.decisionId],
          )
        ).rows[0];
        if (!ruling) throw new Failure(409, 'caseChanged');
      }
    }
    const account = (
      await c.query("SELECT driver_status FROM accounts WHERE id=$1 AND role='customer' FOR UPDATE", [target])
    ).rows[0];
    if (!account || (driver && !['approved', 'suspended'].includes(account.driver_status)))
      throw new Failure(404, 'missing');
    const p = await current(c);
    if (input.policyVersion !== p.version) throw new Failure(409, 'stale');
    const { now } = (await c.query("SELECT date_trunc('milliseconds',discipline_now()) AS now")).rows[0];
    const proven = input.outcome === 'proven';
    const count = proven
      ? 1 +
        (
          await c.query(
            `SELECT count(*)::int AS n FROM violations v LEFT JOIN violation_reviews r ON r.violation_id=v.id
 WHERE v.target=$1 AND v.scope=$2 AND v.outcome='proven' AND r.outcome IS DISTINCT FROM 'lift'
 AND v.starts_at> $3::timestamptz - $4::int * interval '24 hours' AND v.starts_at<=$3`,
            [target, input.scope, now, p.windowDays],
          )
        ).rows[0].n
      : 0;
    const sanction = !proven
      ? 'none'
      : input.permanent
        ? 'permanent'
        : count >= p.stopAt
          ? 'temporary'
          : count >= p.warningAt
            ? 'warning'
            : 'notice';
    const inserted = await c.query(
      `INSERT INTO violations
 (target,actor,scope,category,order_id,ticket_id,ticket_decision,external_ref,attempt,fingerprint,reason,evidence,facts,outcome,sanction,occurrence,policy_version,starts_at,ends_at,appeal_until,safety_hold)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,
 CASE WHEN $15='temporary' THEN $18::timestamptz+$19*interval '1 hour' END,$18::timestamptz+$20*interval '1 hour',$21)
 ON CONFLICT DO NOTHING RETURNING id`,
      [
        target,
        actor,
        input.scope,
        input.category,
        input.orderId,
        input.ticketId,
        input.decisionId,
        input.externalRef,
        input.attempt,
        fingerprint,
        input.reason,
        input.evidence,
        facts,
        input.outcome,
        sanction,
        count,
        p.version,
        now,
        p.stopHours,
        p.appealHours,
        input.pause,
      ],
    );
    if (!inserted.rowCount) throw new Failure(409, 'incidentExists');
    const saved = inserted.rows[0].id;
    await notify(
      c,
      after,
      input.orderId ?? null,
      target!,
      driver ? 'driver' : 'customer',
      'violation',
      saved,
      undefined,
      saved,
    );
    return { id: saved };
  });
}

export function appeal(actor: string, id: number, body: string) {
  return transaction(async (c) => {
    const v = (await c.query('SELECT * FROM violations WHERE id=$1 AND target=$2 FOR UPDATE', [id, actor]))
      .rows[0];
    if (!v) throw new Failure(404, 'missing');
    const prior = (await c.query('SELECT body FROM violation_appeals WHERE violation_id=$1', [id])).rows[0];
    if (prior) {
      if (prior.body !== body) throw new Failure(409, 'alreadyAppealed');
      return { id };
    }
    const added = await c.query(
      `INSERT INTO violation_appeals(violation_id,actor,body)
 SELECT id,target,$2 FROM violations WHERE id=$1 AND outcome='proven' AND appeal_until>discipline_now()`,
      [id, body],
    );
    if (!added.rowCount) throw new Failure(409, 'appealExpired');
    return { id };
  });
}
export function decide(actor: string, id: number, input: z.infer<typeof judgment>) {
  return transaction(async (c, after) => {
    await operator(c, actor);
    const v = (await c.query('SELECT * FROM violations WHERE id=$1 FOR UPDATE', [id])).rows[0];
    if (!v) throw new Failure(404, 'missing');
    // Serialize with all new commitments, corrections and repeat counts for this account.
    await c.query('SELECT id FROM accounts WHERE id=$1 FOR UPDATE', [v.target]);
    const old = (await c.query('SELECT * FROM violation_reviews WHERE violation_id=$1', [id])).rows[0];
    if (old) {
      if (old.actor !== actor || old.reason !== input.reason || old.outcome !== input.outcome)
        throw new Failure(409, 'stale');
      return { id };
    }
    if (input.outcome === 'warn' && !['temporary', 'permanent'].includes(v.sanction))
      throw new Failure(409, 'stale');
    const saved = await c.query(
      `INSERT INTO violation_reviews(violation_id,actor,outcome,reason)
 SELECT violation_id,$2,$3,$4 FROM violation_appeals WHERE violation_id=$1`,
      [id, actor, input.outcome, input.reason],
    );
    if (!saved.rowCount) throw new Failure(409, 'stale');
    await notify(
      c,
      after,
      v.order_id,
      v.target,
      v.scope === 'driver' ? 'driver' : 'customer',
      'violationReview',
      id,
      undefined,
      id,
    );
    return { id };
  });
}
export function resume(actor: string, id: number, reason: string) {
  return transaction(async (c) => {
    await operator(c, actor);
    const o = await c.query(
      `SELECT o.id FROM violations v JOIN orders o ON v.order_id=o.id WHERE v.id=$1 AND v.safety_hold FOR UPDATE OF o`,
      [id],
    );
    if (!o.rowCount) throw new Failure(404, 'missing');
    const r = await c.query(
      `INSERT INTO safety_reviews(violation_id,actor,reason) VALUES($1,$2,$3) ON CONFLICT DO NOTHING`,
      [id, actor, reason],
    );
    if (
      !r.rowCount &&
      !(
        await c.query('SELECT FROM safety_reviews WHERE violation_id=$1 AND actor=$2 AND reason=$3', [
          id,
          actor,
          reason,
        ])
      ).rowCount
    )
      throw new Failure(409, 'stale');
    return { id };
  });
}

export function list(actor: string, admin: boolean) {
  return transaction(async (c) => {
    if (admin) await operator(c, actor);
    const rows = await c.query(
      `SELECT v.id,v.scope,v.category,v.reason,v.outcome,v.order_id AS "orderId",v.sanction,v.occurrence,
 v.policy_version AS "policyVersion",v.starts_at AS "startsAt",v.ends_at AS "endsAt",v.appeal_until AS "appealUntil",
 v.outcome='proven' AND a.violation_id IS NULL AND v.appeal_until>discipline_now() AS "canAppeal",
 EXISTS(SELECT FROM active_blocks b WHERE b.id=v.id) AS active,
 a.body AS appeal,a.created_at AS "appealedAt",r.outcome AS review,r.reason AS result,r.reviewed_at AS "reviewedAt",
 EXISTS(SELECT FROM safety_holds h WHERE h.id=v.id) AS paused
 ${
   admin
     ? `,u.name,v.target,v.actor,v.evidence,v.facts,v.ticket_id AS "ticketId",v.ticket_decision AS "decisionId",v.external_ref AS reference,
 r.actor AS reviewer,s.reason AS clearance,s.actor AS "safetyReviewer",s.reviewed_at AS "clearedAt",
 json_build_object('stopHours',p.stop_hours,'stopAt',p.stop_at,'windowDays',p.window_days,'warningAt',p.warning_at,'appealHours',p.appeal_hours) AS policy`
     : ''
 }
 FROM violations v LEFT JOIN violation_appeals a ON a.violation_id=v.id
 LEFT JOIN violation_reviews r ON r.violation_id=v.id
 ${admin ? 'JOIN accounts u ON u.id=v.target JOIN discipline_policies p ON p.version=v.policy_version LEFT JOIN safety_reviews s ON s.violation_id=v.id' : ''}
 WHERE $2 OR v.target=$1
 ORDER BY paused DESC,(a.violation_id IS NOT NULL AND r.violation_id IS NULL) DESC,v.id DESC`,
      [actor, admin],
    );
    return rows.rows;
  });
}
