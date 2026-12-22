import type { PoolClient } from 'pg';
import { currentDebt } from './finance.js';
import { Failure } from './security.js';
import { checkRoute, coverage } from './coverage.js';
type RequestSlot = {
  owner_id: string;
  origin: string;
  destination: string | null;
  kind: 'ride' | 'parcel' | 'shopping';
  scheduled_at: Date | null;
  details: { payment: string };
  terms: { serviceMinutes: number; transferMinutes: number };
};
export type Driver = {
  id: string;
  available: boolean;
  home_village: string | null;
  temporary_village: string | null;
  temporary_until: Date | null;
  temporary_order_id: number | null;
  phone: string;
  profile: { name: string; vehicle: string; walletPhone?: string; services: string[]; payments: string[] };
};
export type Commitment = { scheduled_at: Date | null; busy_from: Date; busy_until: Date };
export function reception(driver: Driver, now: Date) {
  return driver.temporary_until && driver.temporary_until > now
    ? driver.temporary_village
    : driver.home_village;
}
export async function context(c: PoolClient, id: string, writing: boolean) {
  // For different orders the driver row is the common lock. Read commitments in a NEW statement after acquiring it.
  const driver = (
    await c.query<Driver>(
      `SELECT * FROM accounts WHERE id=$1 AND driver_status='approved' AND NOT suspended FOR ${writing ? 'UPDATE' : 'SHARE'}`,
      [id],
    )
  ).rows[0];
  if (!driver) throw new Failure(writing ? 409 : 403, writing ? 'ineligible' : 'forbidden');
  const config = await coverage(c);
  const debt = await currentDebt(c, id);
  const penaltyBlocked = !!(
    await c.query("SELECT FROM active_blocks WHERE target=$1 AND scope='driver'", [id])
  ).rowCount;
  const blocked = debt >= config.policy.debtLimit || penaltyBlocked;
  const slots = (
    await c.query<Commitment>(
      "SELECT scheduled_at,busy_from,busy_until FROM orders WHERE driver_id=$1 AND status='assigned'",
      [id],
    )
  ).rows;
  const now: Date = (await c.query("SELECT date_trunc('milliseconds',clock_timestamp()) AS t")).rows[0].t;
  const village = reception(driver, now);
  return { driver, config, slots, now, village, debt, blocked, penaltyBlocked };
}
type Context = Awaited<ReturnType<typeof context>>;
export function availability(
  { driver, config, slots, now, village, blocked }: Omit<Context, 'debt' | 'penaltyBlocked'>,
  o: RequestSlot,
  eta: number,
) {
  if (
    blocked ||
    !driver.available ||
    o.owner_id === driver.id ||
    o.origin !== village ||
    !driver.profile.services.includes(o.kind) ||
    !driver.profile.payments.includes(o.details.payment) ||
    !config.policy.enabled[o.kind]
  )
    return null;
  try {
    checkRoute(config, o.origin, o.destination);
  } catch (e) {
    if (e instanceof Failure) return null;
    throw e;
  }
  const arrival = o.scheduled_at ?? new Date(+now + eta * 60000);
  const start = new Date(+arrival - eta * 60000);
  const end = new Date(+arrival + (o.terms.serviceMinutes + o.terms.transferMinutes) * 60000);
  if (
    start < now ||
    slots.some(
      (s) =>
        (!o.scheduled_at && (!s.scheduled_at || s.scheduled_at <= now)) ||
        (start < s.busy_until && s.busy_from < end),
    )
  )
    return null;
  return { arrival, start, end };
}
