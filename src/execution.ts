import { requireIdentity } from './identity.js';
import { notify } from './communication.js';
import { z } from 'zod';
import { transaction, pool } from './db.js';
import { Failure } from './security.js';
import { assignedOrder, readOrders, money, canCancelLate } from './orders.js';
import type { PoolClient } from 'pg';

const version = z.int().min(0).max(2147483646);
const note = z.string().trim().min(1).max(400);
const simple = z.strictObject({
  version,
  action: z.enum(['arrive', 'start', 'pickup', 'complete', 'withdraw']),
});
const reason = z.strictObject({
  version,
  action: z.enum([
    'cancel',
    'cancelLate',
    'failed',
    'disputeArrival',
    'disputeCompletion',
    'resolve',
    'resume',
  ]),
  reason: note,
});
const line = z.strictObject({ name: z.string().trim().min(1).max(80), quantity: z.int().min(0).max(999) });
const proposal = z.strictObject({
  version,
  action: z.literal('propose'),
  lines: z.array(line).min(1).max(100),
  limitPiasters: money,
});
const decision = z.strictObject({ version, action: z.enum(['approve', 'reject']), proposalVersion: version });
const purchase = z.strictObject({
  version,
  action: z.literal('purchase'),
  proposalVersion: version.nullable(),
  costPiasters: z.int().min(1).max(10000000),
});
const handover = z.strictObject({
  version,
  action: z.literal('handover'),
  holder: note,
  reference: note,
  reason: note,
});
export const command = z.union([simple, reason, proposal, decision, purchase, handover]);
type Command = z.infer<typeof command>;
type Line = z.infer<typeof line>;
type Phase =
  'assigned' | 'arrived' | 'started' | 'collected' | 'purchased' | 'review' | 'cancelled' | 'completed';
type Actor = 'customer' | 'driver' | 'admin';
type Execution = {
  version: number;
  phase: Phase;
  arrivedAt?: string;
  arrivalDisputed?: boolean;
  arrivalReviewed?: boolean;
  proposal?: {
    version: number;
    lines: Line[];
    limitPiasters: number;
    decision: 'pending' | 'approved' | 'rejected' | 'withdrawn';
  };
  receipt?: { lines: Line[]; costPiasters: number; proposalVersion: number | null };
  custody?: 'driver' | 'declaredDelivered' | 'transferred';
  holder?: string;
  followUp?: 'handover' | 'completion' | 'resolved';
  lateCancellation?: boolean;
};
type Job = {
  id: number;
  owner_id: string;
  driver_id: string;
  status: string;
  kind: 'ride' | 'parcel' | 'shopping';
  destination: string;
  arrival_at: Date;
  scheduled_at: Date | null;
  terms: { latenessMinutes: number };
  execution: Execution;
  details: { products: Line[]; alternatives: string };
  budget_piasters: number;
  commission_piasters: number;
};
function check(ok: unknown, code = 'transition'): asserts ok {
  if (!ok) throw new Failure(409, code);
}
function permit(ok: boolean) {
  if (!ok) throw new Failure(403, 'forbidden');
}
async function checkBudget(c: PoolClient, o: Job, limit: number) {
  const { policy } = (await c.query('SELECT policy FROM service_config FOR SHARE')).rows[0];
  check(limit <= policy.purchaseMax, 'budget');
  if (limit > policy.purchaseVerificationLimit) {
    await requireIdentity(c, o.owner_id);
  }
}
async function transition(c: PoolClient, o: Job, actor: Actor, input: Command, now: Date) {
  const s = o.execution;
  const phase = s.phase;
  const driver = actor === 'driver',
    customer = actor === 'customer',
    admin = actor === 'admin';
  const ride = o.kind === 'ride',
    shopping = o.kind === 'shopping';
  const p = s.proposal;
  const late = +o.arrival_at + o.terms.latenessMinutes * 60000;
  const atPickup = phase === 'arrived' && !s.arrivalDisputed;
  switch (input.action) {
    case 'arrive':
      permit(driver);
      check(phase === 'assigned');
      check(!o.scheduled_at || now >= o.scheduled_at, 'early');
      // Reservations that overrun their estimate remain real commitments.
      check(
        !(
          await c.query(
            "SELECT 1 FROM orders WHERE driver_id=$1 AND id<>$2 AND status='assigned' AND (scheduled_at IS NULL OR execution->>'phase'<>'assigned')",
            [o.driver_id, o.id],
          )
        ).rowCount,
        'occupied',
      );
      s.phase = 'arrived';
      s.arrivedAt = now.toISOString();
      break;
    case 'start':
      permit(driver);
      check(ride && atPickup);
      s.phase = 'started';
      break;
    case 'pickup':
      permit(driver);
      check(o.kind === 'parcel' && atPickup);
      s.phase = 'collected';
      s.custody = 'driver';
      break;
    case 'propose':
      permit(driver);
      check(shopping && atPickup);
      check(
        input.lines.length === o.details.products.length && input.lines.some((l) => l.quantity > 0),
        'items',
      );
      // Same position as the original line. Zero explicitly omits a product.
      check(
        input.lines.every(
          (l, i) =>
            l.quantity <= o.details.products[i].quantity &&
            (l.name === o.details.products[i].name || o.details.alternatives === 'ask'),
        ),
        'items',
      );
      await checkBudget(c, o, input.limitPiasters);
      s.proposal = {
        version: s.version + 1,
        lines: input.lines,
        limitPiasters: input.limitPiasters,
        decision: 'pending',
      };
      break;
    case 'approve':
    case 'reject':
      permit(customer);
      check(
        shopping && atPickup && p?.decision === 'pending' && input.proposalVersion === p.version,
        'revision',
      );
      if (input.action === 'approve') await checkBudget(c, o, p.limitPiasters);
      p.decision = input.action === 'approve' ? 'approved' : 'rejected';
      break;
    case 'withdraw':
      permit(driver);
      check(shopping && atPickup && p?.decision === 'pending');
      p.decision = 'withdrawn';
      break;
    case 'purchase': {
      permit(driver);
      check(shopping && atPickup);
      check(p?.decision !== 'pending', 'pending');
      const approved = p?.decision === 'approved' ? p : null;
      check(input.proposalVersion === (approved?.version ?? null), 'revision');
      check(input.costPiasters <= (approved?.limitPiasters ?? o.budget_piasters), 'budget');
      if (input.costPiasters > o.budget_piasters) await checkBudget(c, o, input.costPiasters);
      s.receipt = {
        lines: (approved?.lines ?? o.details.products).filter((l) => l.quantity > 0),
        costPiasters: input.costPiasters,
        proposalVersion: input.proposalVersion,
      };
      s.phase = 'purchased';
      s.custody = 'driver';
      break;
    }
    case 'disputeArrival':
      permit(customer);
      check(o.status === 'assigned' && s.arrivedAt && !s.arrivalDisputed && !s.arrivalReviewed);
      s.arrivalDisputed = true;
      break;
    case 'cancelLate':
      permit(customer);
      check(canCancelLate(phase, s.arrivedAt, s.arrivalDisputed, late, +now), 'notLate');
      s.lateCancellation = true;
      s.phase = 'cancelled';
      break;
    case 'cancel':
      if (phase === 'purchased' || phase === 'collected') {
        s.phase = 'review';
        break;
      }
      check(phase === 'assigned' || phase === 'arrived' || (admin && phase === 'started'));
      s.phase = 'cancelled';
      break;
    case 'failed':
      permit(driver);
      check(phase === 'collected' || phase === 'purchased');
      s.phase = 'review';
      break;
    case 'resume':
      permit(admin);
      check(phase === 'review' && s.custody === 'driver');
      s.phase = shopping ? 'purchased' : 'collected';
      break;
    case 'handover':
      permit(admin);
      check(phase === 'review' && s.custody === 'driver');
      s.phase = 'cancelled';
      s.custody = 'transferred';
      s.holder = input.holder;
      s.followUp = 'handover';
      break;
    case 'complete':
      permit(driver);
      check(!s.arrivalDisputed && (phase === 'started' || phase === 'collected' || phase === 'purchased'));
      if (s.custody === 'driver') s.custody = 'declaredDelivered';
      s.phase = 'completed';
      break;
    case 'disputeCompletion':
      permit(customer);
      check(phase === 'completed' && !s.followUp);
      s.followUp = 'completion';
      break;
    case 'resolve':
      permit(admin);
      if (s.arrivalDisputed) {
        s.arrivalDisputed = false;
        s.arrivalReviewed = true;
      } else {
        check(s.followUp === 'completion' || s.followUp === 'handover');
        s.followUp = 'resolved';
      }
      break;
  }
  if (s.phase === 'cancelled' && s.arrivalDisputed) {
    s.arrivalDisputed = false;
  }
  if (s.phase === 'cancelled' && s.proposal?.decision === 'pending') s.proposal.decision = 'withdrawn';
  s.version++;
  return s;
}

export async function execute(user: { id: string; role: string }, id: number, input: Command) {
  const actor = await transaction(async (c, afterCommit) => {
    const o = (await c.query<Job>('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [id])).rows[0];
    if (!o?.driver_id) throw new Failure(404, 'missing');
    const role =
      user.role === 'admin'
        ? 'admin'
        : o.owner_id === user.id
          ? 'customer'
          : o.driver_id === user.id
            ? 'driver'
            : null;
    if (!role) throw new Failure(404, 'missing');
    if (role === 'admin') {
      const grant = await c.query(
        "SELECT FROM accounts WHERE id=$1 AND role='admin' AND can_manage_accounts AND NOT suspended FOR SHARE",
        [user.id],
      );
      permit(!!grant.rowCount);
    }
    // Same lock order as confirmation. Check authority again after waiting.
    const account = (
      await c.query('SELECT driver_status,suspended,home_village FROM accounts WHERE id=$1 FOR UPDATE', [
        o.driver_id,
      ])
    ).rows[0];
    if (role === 'driver') permit(!account.suspended && account.driver_status === 'approved');
    if (input.version !== o.execution.version) {
      const replay = await c.query(
        'SELECT 1 FROM order_events WHERE order_id=$1 AND version=$2 AND actor_id=$3 AND command=$4::jsonb',
        [id, input.version + 1, user.id, input],
      );
      if (replay.rowCount) return role;
      throw new Failure(409, 'revision');
    }
    const now: Date = (await c.query("SELECT date_trunc('milliseconds',clock_timestamp()) AS t")).rows[0].t;
    if (
      !['cancel', 'cancelLate', 'failed', 'handover', 'disputeArrival', 'resolve'].includes(input.action) &&
      (await c.query('SELECT FROM safety_holds WHERE order_id=$1', [id])).rowCount
    )
      throw new Failure(409, 'safetyHold');
    const state = await transition(c, o, role, input, now);
    const closing = o.status === 'assigned' && (state.phase === 'completed' || state.phase === 'cancelled');
    const status = closing ? state.phase : o.status;
    await c.query(
      'UPDATE orders SET status=$2,execution=$3,notice_due_at=CASE WHEN $4 THEN NULL ELSE notice_due_at END,released_at=CASE WHEN $4 THEN $5 ELSE released_at END WHERE id=$1',
      [id, status, state, closing, now],
    );
    await c.query(
      'INSERT INTO order_events(order_id,version,actor_id,actor,happened_at,command,phase) VALUES($1,$2,$3,$4,$5,$6,$7)',
      [id, state.version, user.id, role, now, input, state.phase],
    );
    const action = input.action;
    const reason =
      action === 'disputeArrival'
        ? 'arrival'
        : action === 'disputeCompletion'
          ? 'completion'
          : action === 'failed'
            ? 'delivery'
            : action === 'cancel' && state.phase === 'review'
              ? 'custody'
              : null;
    if (reason && 'reason' in input) {
      await c.query(
        `INSERT INTO tickets(order_id,reporter,reason,details,urgent,source_version)
        VALUES($1,$2,$3,$4,$5,$6)`,
        [
          id,
          role === 'admin' ? o.owner_id : user.id,
          reason,
          input.reason,
          status === 'assigned',
          state.version,
        ],
      );
    }
    if (action === 'arrive' || action === 'propose' || action === 'complete' || action === 'withdraw')
      await notify(c, afterCommit, id, o.owner_id, 'customer', action, state.version);
    if (action === 'approve' || action === 'reject')
      await notify(c, afterCommit, id, o.driver_id, 'driver', action, state.version);
    if (closing && status === 'cancelled') {
      await notify(c, afterCommit, id, o.owner_id, 'customer', 'cancelled', 0);
      await notify(c, afterCommit, id, o.driver_id, 'driver', 'cancelled', 0);
    }
    if (closing && status === 'completed') {
      await c.query(
        'INSERT INTO driver_commissions(order_id,driver_id,amount_piasters,accrued_at,event_version) VALUES($1,$2,$3,$4,$5)',
        [id, o.driver_id, o.commission_piasters, now, state.version],
      );
      const { minutes } = (
        await c.query(
          "SELECT (policy->>'temporaryVillageMinutes')::int AS minutes FROM service_config FOR SHARE",
        )
      ).rows[0];
      const grant = !!o.destination && o.destination !== account.home_village && minutes > 0;
      await c.query(
        'UPDATE accounts SET temporary_village=$2,temporary_order_id=$3,temporary_until=$4 WHERE id=$1',
        [
          o.driver_id,
          grant ? o.destination : null,
          grant ? id : null,
          grant ? new Date(+now + minutes * 60000) : null,
        ],
      );
    }
    return role;
  });
  if (actor === 'driver') return assignedOrder(user.id, id);
  return (await readOrders(actor === 'admin' ? null : user.id, id))[0];
}
export async function returnHome(id: string) {
  const result = await pool.query(
    "UPDATE accounts SET temporary_village=NULL,temporary_until=NULL,temporary_order_id=NULL WHERE id=$1 AND driver_status='approved' AND NOT suspended",
    [id],
  );
  if (!result.rowCount) throw new Failure(403, 'forbidden');
  return { ok: true };
}
