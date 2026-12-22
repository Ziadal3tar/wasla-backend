import { requireIdentity } from './identity.js';
import { official, dispatchZone } from './dispatch.js';
import { addressFields, place } from './addresses.js';
import { notify } from './communication.js';
import { context, availability } from './eligibility.js';
import { driverName } from './feedback.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { PoolClient } from 'pg';
import { transaction, pool } from './db.js';
import { coverage, checkRoute } from './coverage.js';
import { Failure, phone, name } from './security.js';

const text = (max: number) => z.string().trim().min(1).max(max);
export const money = z.int().min(100).max(10000000);
const address = z.strictObject({
  villageId: z.uuid().nullish(),
  village: place.describe(
    'General locality visible to candidate drivers. Keep door details and contact information in private fields.',
  ),
  landmark: z.string().trim().max(100).default(''),
  street: addressFields.street.optional(),
  notes: addressFields.notes.optional(),
});
const startPoint = address.extend({
  zoneId: z
    .uuid()
    .optional()
    .describe('Optional reception village for a custom pickup. Does not replace the written address.'),
});
const common = {
  favoriteId: z
    .uuid()
    .toLowerCase()
    .optional()
    .describe('Saved driver only. Creates an exclusive invitation. Timeout never publishes automatically.'),
  destination: address,
  scheduledAt: z.iso
    .datetime({ local: true, precision: -1 })
    .refine((s) => s.length === 16)
    .nullable()
    .describe(
      'null for immediate, otherwise YYYY-MM-DDTHH:mm in Africa/Cairo. Ambiguous and nonexistent minutes are rejected.',
    ),
  pricePiasters: money,
  payment: z.enum(['cash', 'wallet']),
  other: z.strictObject({ name, phone }).nullable(),
};
export const orderInput = z.discriminatedUnion('kind', [
  z.strictObject({
    ...common,
    kind: z.literal('ride'),
    pickup: startPoint,
    passengers: z.int().min(1).max(20),
    luggage: z.string().trim().max(150),
  }),
  z.strictObject({
    ...common,
    kind: z.literal('parcel'),
    pickup: startPoint,
    parcelDescription: text(250),
    recipientName: name,
    recipientPhone: phone,
    payer: z.enum(['sender', 'recipient']),
  }),
  z.strictObject({
    ...common,
    kind: z.literal('shopping'),
    pickup: startPoint.describe('Village where shopping starts, even without a named shop'),
    products: z
      .array(z.strictObject({ name: text(80), quantity: z.int().min(1).max(999) }))
      .min(1)
      .max(100),
    budgetPiasters: money,
    shop: z.string().trim().max(100),
    alternatives: z.enum(['ask', 'skip']),
    funding: z.enum(['customer', 'driver']),
  }),
]);
type Input = z.infer<typeof orderInput>;
async function cairo(c: PoolClient, local: string | null) {
  if (!local) return null;
  // Round-trip through the zone and reject both gaps and repeated hours at DST changes.
  const row = (
    await c.query(
      `WITH wall AS (SELECT $1::timestamp AS t),
 candidate AS (SELECT t,t AT TIME ZONE 'Africa/Cairo' AS instant FROM wall)
 SELECT instant,instant>clock_timestamp() AS future FROM candidate
 WHERE instant AT TIME ZONE 'Africa/Cairo'=t
 AND (instant-interval '1 hour') AT TIME ZONE 'Africa/Cairo'<>t
 AND (instant+interval '1 hour') AT TIME ZONE 'Africa/Cairo'<>t`,
      [local],
    )
  ).rows[0];
  if (!row?.future) throw new Failure(400, 'schedule');
  return row.instant;
}
type Row = {
  direct_state: 'waiting' | 'offered' | 'declined' | 'published' | null;
  reply_until: Date;
  direct_name: string;
  quote_until: Date | null;
  id: number;
  customer: string;
  created_at: Date;
  scheduled_at: Date | null;
  status: string;
  execution: Record<string, unknown>;
  history: unknown[];
  due: boolean;
  safety_hold: boolean;
  server_time: Date;
  released_at: Date | null;
  accrued: number | null;
  details: Record<string, unknown>;
  price_piasters: number;
  budget_piasters: number | null;
  commission_piasters: number;
  terms: Record<string, number>;
  fingerprint: string;
  offer_id: string | null;
  agreed_piasters: number;
  confirmed_at: Date;
  arrival_at: Date;
  driver_contact: { driver: string; phone: string; vehicle: string; walletPhone?: string };
};
export function canCancelLate(
  phase: string,
  arrivedAt: unknown,
  disputed: unknown,
  deadline: number,
  now: number,
) {
  return (
    (phase === 'assigned' || phase === 'arrived') &&
    now > deadline &&
    (!arrivedAt || Date.parse(String(arrivedAt)) > deadline || disputed === true)
  );
}
function present(r: Row) {
  return {
    id: r.id,
    ...(r.status === 'cancelled' && !r.offer_id
      ? { cancelledBeforeAssignmentAt: r.released_at!.toISOString() }
      : {}),
    ...(r.direct_state && r.status === 'awaiting_offers'
      ? {
          invitation: {
            name: driverName(r.direct_name),
            replyUntil: r.reply_until.toISOString(),
            ...(r.direct_state === 'offered' && r.quote_until
              ? { offerUntil: r.quote_until.toISOString() }
              : {}),
            state:
              r.direct_state === 'waiting' && r.reply_until <= r.server_time
                ? 'timeout'
                : r.direct_state === 'offered' && (!r.quote_until || r.quote_until <= r.server_time)
                  ? 'offerExpired'
                  : r.direct_state,
          },
        }
      : {}),
    customer: r.customer,
    created: r.created_at.getTime(),
    status: r.status,
    ...(r.offer_id
      ? {
          execution: {
            ...r.execution,
            history: r.history,
            due: r.due,
            safetyHold: r.safety_hold,
            lateCancellationAllowed: canCancelLate(
              String(r.execution.phase),
              r.execution.arrivedAt,
              r.execution.arrivalDisputed,
              +r.arrival_at + r.terms.latenessMinutes * 60000,
              +r.server_time,
            ),
            releasedAt: r.released_at?.toISOString() ?? null,
            accruedPiasters: r.accrued,
          },
          confirmation: {
            offerId: r.offer_id,
            pricePiasters: r.agreed_piasters,
            confirmedAt: r.confirmed_at.toISOString(),
            arrivalAt: r.arrival_at.toISOString(),
            ...r.driver_contact,
          },
        }
      : {}),
    commissionPiasters: r.commission_piasters,
    ...r.terms,
    request: {
      ...r.details,
      pricePiasters: r.price_piasters,
      budgetPiasters: r.budget_piasters,
      scheduledAt: r.scheduled_at?.toISOString() ?? null,
    },
  };
}
const select = `SELECT o.*,a.phone AS customer,
 EXISTS(SELECT FROM safety_holds WHERE order_id=o.id) AS safety_hold,
 f.profile->>'name' AS direct_name,
 (SELECT expires_at FROM offers WHERE order_id=o.id AND driver_id=o.direct_driver_id AND status='active') AS quote_until,
 (o.scheduled_at IS NULL OR o.scheduled_at<=clock_timestamp()) AS due,
 clock_timestamp() AS server_time,
 (SELECT amount_piasters FROM driver_commissions WHERE order_id=o.id) AS accrued,
 COALESCE((SELECT jsonb_agg(jsonb_build_object('version',e.version,'actor',e.actor,'at',e.happened_at,'command',CASE WHEN e.command->>'action' IN ('disputeArrival','disputeCompletion','failed') OR (e.phase='review' AND e.command->>'action'='cancel') THEN e.command-'reason' ELSE e.command END,'phase',e.phase) ORDER BY e.version)
 FROM order_events e WHERE e.order_id=o.id),'[]') AS history
 FROM orders o JOIN accounts a ON a.id=o.owner_id LEFT JOIN accounts f ON f.id=o.direct_driver_id`;
export async function createOrder(owner: string, key: string, input: Input) {
  const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  return transaction(async (c, after) => {
    // Lock only this owner's attempt. Replays must not depend on today's route, prices or time.
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [owner + key]);
    const previous = (await c.query<Row>(select + ' WHERE owner_id=$1 AND attempt=$2', [owner, key])).rows[0];
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new Failure(409, 'keyConflict');
      return present(previous);
    }
    const { instant, kind, from, to, pricePiasters, budget, commission, details, terms, p } = await prepare(
      c,
      owner,
      input,
    );
    const saved = await c.query(
      `INSERT INTO orders(owner_id,attempt,fingerprint,scheduled_at,kind,origin,destination,
 price_piasters,budget_piasters,commission_piasters,details,terms,direct_driver_id,direct_state,reply_until)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,clock_timestamp()+$15*interval '1 minute') RETURNING id`,
      [
        owner,
        key,
        fingerprint,
        instant,
        kind,
        from.id,
        to?.id ?? null,
        pricePiasters,
        budget,
        commission,
        details,
        terms,
        input.favoriteId,
        input.favoriteId ? 'waiting' : null,
        input.favoriteId ? p.directMinutes : null,
      ],
    );
    if (input.favoriteId) {
      const id = saved.rows[0].id;
      await c.query('UPDATE orders SET notice_due_at=reply_until WHERE id=$1', [id]);
      await notify(c, after, id, input.favoriteId, 'driver', 'invitation', 0);
    }
    return present((await c.query<Row>(select + ' WHERE o.id=$1', [saved.rows[0].id])).rows[0]);
  });
}
export async function assignedOrder(driver: string, id: number) {
  const result = await pool.query<Row>(
    select +
      ` JOIN accounts d ON d.id=o.driver_id
  WHERE o.id=$1 AND o.driver_id=$2 AND o.status<>'awaiting_offers' AND d.driver_status='approved' AND NOT d.suspended`,
    [id, driver],
  );
  if (!result.rowCount) throw new Failure(404, 'missing');
  return present(result.rows[0]);
}
export const orderId = z.coerce.number().int().min(1).max(2147483647);
// Source is the original request only, independent of later execution or a current address book.
export async function repeatSource(owner: string, id: number) {
  const {
    rows: [source],
  } = await pool.query(
    `SELECT id,details AS request, price_piasters AS "pricePiasters",
   budget_piasters AS "budgetPiasters",agreed_piasters AS "agreedPiasters", scheduled_at IS NOT NULL AS scheduled
   FROM orders WHERE owner_id=$1 AND id=$2`,
    [owner, id],
  );
  if (!source) throw new Failure(404, 'missing');
  return source;
}
export async function readOrders(owner: string | null, id?: number, before?: number) {
  return (
    await pool.query<Row>(
      select +
        ` WHERE ($1::uuid IS NULL OR owner_id=$1)
 AND ($2::integer IS NULL OR o.id=$2) AND ($3::integer IS NULL OR o.id<$3) ORDER BY o.id DESC LIMIT 50`,
      [owner, id ?? null, before ?? null],
    )
  ).rows.map(present);
}

async function favoriteContext(c: PoolClient, owner: string, id: string) {
  const favorite = await c.query('SELECT 1 FROM favorites WHERE owner_id=$1 AND driver_id=$2 FOR SHARE', [
    owner,
    id,
  ]);
  if (!favorite.rowCount) throw new Failure(409, 'ineligible');
  try {
    return await context(c, id, false);
  } catch (e) {
    if (e instanceof Failure && e.status === 403) throw new Failure(409, 'ineligible');
    throw e;
  }
}
export function preview(owner: string, input: Input) {
  if (!input.favoriteId) throw new Failure(400, 'invalid');
  return transaction(async (c) => {
    await prepare(c, owner, input);
    return { ok: true };
  });
}
async function prepare(c: PoolClient, owner: string, input: Input) {
  const user = (
    await c.query("SELECT id FROM accounts WHERE id=$1 AND NOT suspended AND role='customer' FOR SHARE", [
      owner,
    ])
  ).rows[0];
  if (!user) throw new Failure(403, 'forbidden');
  if ((await c.query("SELECT FROM active_blocks WHERE target=$1 AND scope='orders'", [owner])).rowCount)
    throw new Failure(409, 'orderingBlocked');
  const { kind, pickup, destination, scheduledAt, pricePiasters } = input;
  const ctx = input.favoriteId ? await favoriteContext(c, owner, input.favoriteId) : null;
  const config = ctx?.config ?? (await coverage(c));
  const p = config.policy;
  if (!p.enabled[kind]) throw new Failure(409, 'service');
  const origin = official(config, pickup);
  const end = official(config, destination);
  const instant = await cairo(c, scheduledAt);
  const zone =
    origin?.id ?? (await dispatchZone(c, config, owner, input, end?.id ?? null, instant, ctx?.village));
  const [from, to] = checkRoute(config, zone, end?.id ?? null);
  const budget = input.kind === 'shopping' ? input.budgetPiasters : null;
  if (budget !== null) {
    if (budget > p.purchaseMax) throw new Failure(400, 'budget');
    if (budget > p.purchaseVerificationLimit) await requireIdentity(c, owner);
  }
  const commission = Date.now() < p.freeFrom + p.freeDays * 86400000 ? 0 : p.commissionPiasters[kind];
  const terms = {
    serviceMinutes: p.serviceMinutes[kind],
    transferMinutes: p.transferMinutes,
    latenessMinutes: p.latenessMinutes,
  };
  if (
    ctx &&
    !availability(
      ctx,
      {
        owner_id: owner,
        origin: from.id,
        destination: to?.id ?? null,
        kind,
        scheduled_at: instant,
        details: input,
        terms,
      },
      1,
    )
  )
    throw new Failure(409, 'ineligible');
  const details = {
    ...input,
    favoriteId: undefined,
    pricePiasters: undefined,
    budgetPiasters: undefined,
    scheduledAt: undefined,
    pickup: {
      ...pickup,
      villageId: origin?.id,
      area: origin?.area,
      zoneId: origin ? undefined : pickup.zoneId,
      dispatchVillage: origin ? undefined : from.name,
    },
    destination: { ...destination, villageId: to?.id, area: to?.area },
  };

  return { instant, kind, from, to, pricePiasters, budget, commission, details, terms, p };
}
