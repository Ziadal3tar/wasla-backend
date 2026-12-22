import { notify, invalidate } from './communication.js';
import { context, reception, availability, type Driver, type Commitment } from './eligibility.js';
import { awards, type TrustRow } from './trust.js';
import { publicRating, driverName } from './feedback.js';
import { z } from 'zod';
import type { PoolClient } from 'pg';
import { env, transaction } from './db.js';
import { Failure } from './security.js';
import { coverage } from './coverage.js';
import { money, orderInput, readOrders } from './orders.js';

const uuid = z.uuid().toLowerCase();
export const quoteInput = z.strictObject({
  pricePiasters: money,
  eta: z.int().min(1).max(180),
  replaceId: uuid.optional(),
  scope: z.enum(['public', 'exclusive']).default('public'),
});
export const confirmInput = z.strictObject({ offerId: uuid, pricePiasters: money });
type Job = {
  direct_state: string | null;
  direct_driver_id: string | null;
  reply_until: Date | null;
  id: number;
  owner_id: string;
  origin: string;
  destination: string | null;
  kind: 'ride' | 'parcel' | 'shopping';
  scheduled_at: Date | null;
  details: z.infer<typeof orderInput>;
  terms: { serviceMinutes: number; transferMinutes: number };
  price_piasters: number;
  budget_piasters: number | null;
  status: string;
  offer_id: string | null;
  agreed_piasters: number;
  execution: { phase: string };
};
type Quote = {
  id: string;
  driver_id: string;
  status: string;
  expires_at: Date;
  eta: number;
  price_piasters: number;
};

async function lockedOrder(c: PoolClient, id: number, owner?: string) {
  const o = (
    await c.query<Job>('SELECT * FROM orders WHERE id=$1 AND ($2::uuid IS NULL OR owner_id=$2) FOR UPDATE', [
      id,
      owner ?? null,
    ])
  ).rows[0];
  if (!o) throw new Failure(404, 'missing');
  return o;
}

// The general label is user supplied. Do not expose contact strings or apartment details.
function publicPlace(point: Job['details']['pickup']) {
  if (point.villageId) return point.village;
  const general = point.village
    .split(
      /(?:https?:|www\.|\S+@|(?:\p{N}[\s().+-]*){6}|(?:^|\s)(?:هاتف|موبايل|تليفون|شقة|شقه|عمارة|عماره|الدور|منزل|بيت رقم|بناية|الطابق|apartment|flat|floor)\s)/iu,
    )[0]
    .trim();
  return general || 'مكان مخصص';
}

function pricing(o: Job) {
  const d = o.details;
  // Never spread details here. Even luggage, product and parcel text may contain contact information.
  return {
    orderId: o.id,
    ...(o.direct_state === 'waiting' ? { replyUntil: o.reply_until!.toISOString() } : {}),
    kind: o.kind,
    origin: publicPlace(d.pickup),
    destination: publicPlace(d.destination),
    payment: d.payment,
    scheduledAt: o.scheduled_at?.toISOString() ?? null,
    pricePiasters: o.price_piasters,
    ...(d.kind === 'ride'
      ? { passengers: d.passengers, luggage: !!d.luggage }
      : d.kind === 'parcel'
        ? { payer: d.payer }
        : {
            funding: d.funding,
            budgetPiasters: o.budget_piasters,
            items: d.products.length,
            units: d.products.reduce((sum, p) => sum + p.quantity, 0),
          }),
  };
}
function quote(q: Pick<Quote, 'id' | 'eta' | 'price_piasters' | 'expires_at'>) {
  return { id: q.id, eta: q.eta, pricePiasters: q.price_piasters, expiresAt: q.expires_at.toISOString() };
}
export function market(id: string) {
  return transaction(async (c) => {
    const ctx = await context(c, id, false);
    const open =
      ctx.driver.available && !ctx.blocked
        ? (
            await c.query<Job>(
              `SELECT * FROM orders WHERE status='awaiting_offers' AND origin=$1 AND owner_id<>$2
 AND NOT EXISTS (SELECT FROM public_declines WHERE driver_id=$2 AND order_id=orders.id)
 AND (direct_state IS NULL OR direct_state='published' OR
 (direct_state='waiting' AND direct_driver_id=$2 AND reply_until>clock_timestamp()))
 ORDER BY id DESC`,
              [ctx.village, id],
            )
          ).rows
        : [];
    const history = await c.query<
      Job & { quote_id: string; quote_status: string; quote_price: number; eta: number; expires_at: Date }
    >(
      `SELECT o.*,q.id AS quote_id,q.status AS quote_status,q.eta,q.price_piasters AS quote_price,q.expires_at
 FROM offers q JOIN orders o ON o.id=q.order_id WHERE q.driver_id=$1 AND q.status<>'replaced' ORDER BY q.issued_at DESC`,
      [id],
    );
    const offers = history.rows.map((r) => ({
      ...pricing(r),
      ...(r.status === 'cancelled' && !r.offer_id ? { phase: 'cancelled' } : {}),
      ...(r.quote_status === 'selected'
        ? {
            orderStatus: r.status,
            due: !r.scheduled_at || r.scheduled_at <= ctx.now,
            phase: r.execution.phase,
          }
        : {}),
      ...quote({ id: r.quote_id, eta: r.eta, price_piasters: r.quote_price, expires_at: r.expires_at }),
      status: r.quote_status === 'active' && r.expires_at <= ctx.now ? 'expired' : r.quote_status,
    }));
    return {
      available: ctx.driver.available,
      debt: ctx.debt,
      limit: ctx.config.policy.debtLimit,
      blocked: ctx.blocked,
      penaltyBlocked: ctx.penaltyBlocked,
      temporary:
        ctx.driver.temporary_until && ctx.driver.temporary_until > ctx.now
          ? { until: ctx.driver.temporary_until.toISOString(), orderId: ctx.driver.temporary_order_id }
          : null,
      village: ctx.config.villages.find((v) => v.id === ctx.village)?.name ?? null,
      cancelledInvitations: (
        await c.query(
          "SELECT id FROM orders WHERE direct_driver_id=$1 AND direct_state='waiting' AND status='cancelled' AND offer_id IS NULL",
          [id],
        )
      ).rows.map((o) => o.id),
      jobs: open.filter((o) => availability(ctx, o, 1)).map(pricing),
      offers,
    };
  });
}
export function submit(driver: string, id: number, input: z.infer<typeof quoteInput>) {
  return transaction(async (c, after) => {
    const o = await lockedOrder(c, id);
    const exclusive = o.direct_state !== null && o.direct_state !== 'published';
    if (exclusive && o.direct_driver_id !== driver) throw new Failure(404, 'missing');
    if (o.status === 'cancelled') throw new Failure(409, 'orderCancelled');
    if (o.status !== 'awaiting_offers') throw new Failure(409, 'assigned');
    if (exclusive !== (input.scope === 'exclusive') || (exclusive && o.direct_state !== 'waiting'))
      throw new Failure(409, 'invitationChanged');
    if (
      !exclusive &&
      (await c.query('SELECT FROM public_declines WHERE driver_id=$1 AND order_id=$2', [driver, id])).rowCount
    )
      throw new Failure(409, 'declinedPublic');
    const previous = (
      await c.query<Quote & { notice_source: number; continued_notice: number | null }>(
        "SELECT * FROM offers WHERE order_id=$1 AND driver_id=$2 AND status='active' FOR UPDATE",
        [id, driver],
      )
    ).rows[0];
    const ctx = await context(c, driver, true);
    if (ctx.penaltyBlocked) throw new Failure(409, 'drivingBlocked');
    if (ctx.blocked) throw new Failure(409, 'debtLimit');
    if (!availability(ctx, o, input.eta)) throw new Failure(409, 'ineligible');
    if (input.replaceId ? input.replaceId !== previous?.id : previous && previous.expires_at > ctx.now)
      throw new Failure(409, 'quoteChanged');
    if (exclusive) {
      const responded = await c.query(
        "UPDATE orders SET direct_state='offered' WHERE id=$1 AND reply_until>clock_timestamp()",
        [id],
      );
      if (!responded.rowCount) throw new Failure(409, 'invitationChanged');
    }
    if (previous) await c.query("UPDATE offers SET status='replaced' WHERE id=$1", [previous.id]);
    const fresh = !previous || previous.expires_at <= ctx.now;
    // A renewal changes the confirmation UUID. Keep the pending device notice if its terms still hold.
    const continued =
      !fresh && previous.price_piasters === input.pricePiasters && previous.eta === input.eta
        ? (previous.continued_notice ?? previous.notice_source)
        : null;
    const result = await c.query<Quote & { notice_source: number }>(
      `INSERT INTO offers(order_id,driver_id,price_piasters,eta,issued_at,expires_at,continued_notice)
 VALUES($1,$2,$3,$4,$5,$5::timestamptz+$6*interval '1 minute',$7) RETURNING *`,
      [id, driver, input.pricePiasters, input.eta, ctx.now, ctx.config.policy.offerMinutes, continued],
    );
    const saved = result.rows[0];
    if (exclusive) await c.query('UPDATE orders SET notice_due_at=$2 WHERE id=$1', [id, saved.expires_at]);
    if (continued === null)
      await notify(
        c,
        after,
        id,
        o.owner_id,
        'customer',
        fresh ? 'offer' : 'offerChanged',
        saved.notice_source,
      );
    else invalidate(after, id, o.owner_id, 'customer');
    return quote(saved);
  });
}
export function choices(owner: string, id: number) {
  return transaction(async (c) => {
    const o = (await c.query<Job>('SELECT * FROM orders WHERE owner_id=$1 AND id=$2', [owner, id])).rows[0];
    if (!o) throw new Failure(404, 'missing');
    if (o.status !== 'awaiting_offers') return [];
    const config = await coverage(c, o.destination ? [o.origin, o.destination] : undefined);
    const candidates = (
      await c.query<
        Driver & TrustRow & { quote_id: string; eta: number; expires_at: Date; price_piasters: number }
      >(
        `SELECT s.*,a.id,a.available,a.profile,a.home_village,a.temporary_village,a.temporary_until,
    q.id AS quote_id,q.eta,q.expires_at,q.price_piasters
    FROM offers q JOIN accounts a ON a.id=q.driver_id
    JOIN driver_trust s ON s.id=a.id
    JOIN driver_balances db ON db.driver_id=a.id
    WHERE NOT EXISTS(SELECT FROM active_blocks WHERE target=a.id AND scope='driver') AND db.debt<$2 AND q.order_id=$1 AND q.status='active' AND q.expires_at>clock_timestamp()
    AND a.driver_status='approved' AND NOT a.suspended AND a.available ORDER BY q.issued_at,q.id`,
        [id, config.policy.debtLimit],
      )
    ).rows;
    if (!candidates.length) return [];
    const commitments = (
      await c.query<Commitment & { driver_id: string }>(
        `SELECT driver_id,scheduled_at,busy_from,busy_until FROM orders
     WHERE driver_id=ANY($1) AND status='assigned'`,
        [candidates.map((d) => d.id)],
      )
    ).rows;
    const now: Date = (await c.query('SELECT clock_timestamp() AS t')).rows[0].t;
    return candidates
      .filter(
        (driver) =>
          driver.expires_at > now &&
          availability(
            {
              driver,
              config,
              now,
              village: reception(driver, now),
              blocked: false,
              slots: commitments.filter((s) => s.driver_id === driver.id),
            },
            o,
            driver.eta,
          ),
      )
      .map((d) => ({
        ...quote({ ...d, id: d.quote_id }),
        serverTime: now.toISOString(),
        driver: driverName(d.profile.name),
        rating: publicRating(d),
        badges: awards(d),
      }));
  });
}
export async function cancelPending(owner: string, id: number) {
  await transaction(async (c, after) => {
    const o = await lockedOrder(c, id, owner);
    // Terminal with no winning offer uniquely identifies a replay, even after a lost response.
    if (o.status === 'cancelled' && !o.offer_id) return;
    if (o.status !== 'awaiting_offers') throw new Failure(409, 'assigned');
    await c.query(
      `WITH closed AS (
        UPDATE orders SET status='cancelled',notice_due_at=NULL,execution='{"phase":"cancelled","version":1}',
          released_at=clock_timestamp() WHERE id=$1 RETURNING id,owner_id,released_at
      )
      INSERT INTO order_events(order_id,version,actor_id,actor,happened_at,command,phase)
      SELECT id,1,owner_id,'customer',released_at,$2,'cancelled' FROM closed`,
      [id, { action: 'cancel', version: 0, reason: 'إلغاء العميل قبل اختيار السائق' }],
    );
    const closed = await c.query(
      "UPDATE offers SET status='closed' WHERE order_id=$1 AND status='active' RETURNING driver_id",
      [id],
    );
    invalidate(after, id, owner, 'customer');
    const affected = new Set<string>(closed.rows.map((r) => r.driver_id));
    if (o.direct_state === 'waiting' && o.direct_driver_id) affected.add(o.direct_driver_id);
    for (const driver of affected) await notify(c, after, id, driver, 'driver', 'cancelled', 0);
  });
  return (await readOrders(owner, id))[0];
}

export async function confirm(owner: string, id: number, input: z.infer<typeof confirmInput>) {
  await transaction(async (c, afterCommit) => {
    const o = await lockedOrder(c, id, owner);
    if (o.status !== 'awaiting_offers') {
      if (!o.offer_id && o.status === 'cancelled') throw new Failure(409, 'orderCancelled');
      if (o.offer_id === input.offerId && o.agreed_piasters === input.pricePiasters) return;
      throw new Failure(409, 'assigned');
    }
    const q = (
      await c.query<Quote>(
        "SELECT * FROM offers WHERE order_id=$1 AND id=$2 AND status='active' FOR UPDATE",
        [id, input.offerId],
      )
    ).rows[0];
    if (!q || q.price_piasters !== input.pricePiasters) throw new Failure(409, 'quoteChanged');
    if (
      o.direct_state &&
      o.direct_state !== 'published' &&
      (o.direct_state !== 'offered' || o.direct_driver_id !== q.driver_id)
    )
      throw new Failure(409, 'invitationChanged');
    const ctx = await context(c, q.driver_id, true);
    if (q.expires_at <= ctx.now) throw new Failure(409, 'quoteExpired');
    const slot = availability(ctx, o, q.eta);
    if (!slot) throw new Failure(409, 'ineligible');
    const saved = await c.query(
      `UPDATE orders SET notice_due_at=scheduled_at-$11::int*interval '1 second',status='assigned',driver_id=$2,offer_id=$3,agreed_piasters=$4,
 confirmed_at=$5,arrival_at=$6,busy_from=$7,busy_until=$8,driver_contact=$10 WHERE id=$1 AND $9::timestamptz>clock_timestamp()`,
      [
        id,
        q.driver_id,
        q.id,
        q.price_piasters,
        ctx.now,
        slot.arrival,
        slot.start,
        slot.end,
        q.expires_at,
        {
          driver: ctx.driver.profile.name,
          phone: ctx.driver.phone,
          vehicle: ctx.driver.profile.vehicle,
          walletPhone: o.details.payment === 'wallet' ? ctx.driver.profile.walletPhone : undefined,
        },
        env.BOOKING_REMINDER_SECONDS,
      ],
    );
    if (!saved.rowCount) throw new Failure(409, 'quoteExpired');
    const affected = await c.query(
      "UPDATE offers SET status=CASE WHEN id=$2 THEN 'selected' ELSE 'closed' END WHERE order_id=$1 AND status='active' RETURNING driver_id,status",
      [id, q.id],
    );
    for (const row of affected.rows)
      if (row.status === 'closed') await notify(c, afterCommit, id, row.driver_id, 'driver', 'notChosen', 0);
    await notify(c, afterCommit, id, owner, 'customer', 'assigned', 0);
    await notify(c, afterCommit, id, q.driver_id, 'driver', 'assigned', 0);
  });
  return (await readOrders(owner, id))[0];
}

export function decline(driver: string, id: number, scope: 'public' | 'exclusive' = 'exclusive') {
  return transaction(async (c, after) => {
    const o = await lockedOrder(c, id);
    if (scope === 'public') {
      if (o.direct_state && o.direct_state !== 'published') throw new Failure(404, 'missing');
      if (o.status !== 'awaiting_offers')
        throw new Failure(409, o.status === 'cancelled' ? 'orderCancelled' : 'assigned');
      const ctx = await context(c, driver, false);
      if (!availability(ctx, o, 1)) throw new Failure(404, 'missing');
      if (
        (
          await c.query(
            "SELECT FROM offers WHERE order_id=$1 AND driver_id=$2 AND status='active' AND expires_at>clock_timestamp()",
            [id, driver],
          )
        ).rowCount
      )
        throw new Failure(409, 'quoteChanged');
      await c.query('INSERT INTO public_declines(driver_id,order_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [
        driver,
        id,
      ]);
      return { ok: true };
    }
    if (o.direct_driver_id !== driver) throw new Failure(404, 'missing');
    const approved = await c.query(
      "SELECT 1 FROM accounts WHERE id=$1 AND driver_status='approved' AND NOT suspended FOR SHARE",
      [driver],
    );
    if (!approved.rowCount) throw new Failure(403, 'forbidden');
    if (o.status === 'cancelled') throw new Failure(409, 'orderCancelled');
    if (o.direct_state === 'declined') return { ok: true };
    const result = await c.query(
      `UPDATE orders SET direct_state='declined',notice_due_at=NULL
 WHERE id=$1 AND status='awaiting_offers' AND direct_state='waiting' AND reply_until>clock_timestamp()`,
      [id],
    );
    if (!result.rowCount) throw new Failure(409, 'invitationChanged');
    await notify(c, after, id, o.owner_id, 'customer', 'declined', 0);
    return { ok: true };
  });
}
export async function publish(owner: string, id: number) {
  await transaction(async (c, after) => {
    const o = await lockedOrder(c, id, owner);
    if (o.status === 'cancelled') throw new Failure(409, 'orderCancelled');
    if (o.direct_state === 'published') return;
    // The same order lock serializes replies, publication and confirmation.
    const released = await c.query(
      `UPDATE orders SET direct_state='published',notice_due_at=NULL
 WHERE id=$1 AND status='awaiting_offers' AND (
 direct_state='declined' OR (direct_state='waiting' AND reply_until<=clock_timestamp())
 OR (direct_state='offered' AND NOT EXISTS(
 SELECT FROM offers WHERE order_id=$1 AND status='active' AND expires_at>clock_timestamp())))`,
      [id],
    );
    if (!released.rowCount) throw new Failure(409, 'invitationChanged');
    invalidate(after, id, owner, 'customer');
    await c.query("UPDATE offers SET status='replaced' WHERE order_id=$1 AND status='active'", [id]);
  });
  return (await readOrders(owner, id))[0];
}
