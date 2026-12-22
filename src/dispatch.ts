import type { PoolClient } from 'pg';
import { checkRoute, villageKey, type Coverage } from './coverage.js';
import { Failure } from './security.js';

// Resolve names on the server even when the client omits the ID. A known paused village stays paused.
export function official(config: Coverage, point: { village: string; villageId?: string | null }) {
  const key = villageKey(point.village);
  if (!key) throw new Failure(400, 'addressVillage');
  const village = config.villages.find((v) => villageKey(v.name) === key);
  if (point.villageId && village?.id !== point.villageId) throw new Failure(409, 'renamed');
  if (village && (!village.enabled || config.pausedRegions.includes(village.area)))
    throw new Failure(409, 'village');
  if (!village && config.pausedRegions.some((a) => villageKey(a) === key)) throw new Failure(409, 'village');
  return village;
}

// Choose ONE reception zone. No geocoding or claim of physical proximity.
// The market still rechecks individual availability, time, debt and sanctions on every decision.
export async function dispatchZone(
  c: PoolClient,
  config: Coverage,
  owner: string,
  input: {
    kind: 'ride' | 'parcel' | 'shopping';
    payment: string;
    pickup: { village: string; zoneId?: string };
  },
  destination: string | null,
  instant: Date | null,
  preferred?: string | null,
) {
  const explicit = input.pickup.zoneId ?? preferred;
  if (explicit) return explicit;
  const key = villageKey(input.pickup.village);
  const candidates = config.villages.filter((v) => {
    try {
      checkRoute(config, v.id, destination);
      return true;
    } catch (e) {
      if (e instanceof Failure) return false;
      throw e;
    }
  });
  const supply = await c.query<{ zone: string; online: number; total: number }>(
    `
    SELECT CASE WHEN a.temporary_until>now() THEN a.temporary_village ELSE a.home_village END zone,
      count(*) FILTER (WHERE a.available AND NOT EXISTS (
        SELECT FROM orders o WHERE o.driver_id=a.id AND o.status='assigned' AND (
          ($5::timestamptz IS NULL AND (o.scheduled_at IS NULL OR o.scheduled_at<=now()))
          OR (o.busy_from < coalesce($5,now()+interval '1 minute') + make_interval(mins=>$6)
             AND coalesce($5-interval '1 minute',now()) < o.busy_until)
        )
      ))::int online, count(*)::int total
    FROM accounts a JOIN driver_balances b ON b.driver_id=a.id
    WHERE a.id<>$1 AND a.driver_status='approved' AND NOT a.suspended
      AND (a.profile->'services') ? $2 AND (a.profile->'payments') ? $3
      AND b.debt<$4 AND NOT EXISTS (SELECT FROM active_blocks WHERE target=a.id AND scope='driver')
    GROUP BY 1`,
    [
      owner,
      input.kind,
      input.payment,
      config.policy.debtLimit,
      instant,
      config.policy.serviceMinutes[input.kind] + config.policy.transferMinutes,
    ],
  );
  const counts = new Map(supply.rows.map((s) => [s.zone, s]));
  const ranked = candidates
    .map((v) => {
      const { online, total } = counts.get(v.id) ?? { online: 0, total: 0 };
      const area = villageKey(v.area) === key;
      const named = (' ' + key + ' ').includes(' ' + villageKey(v.name) + ' ');
      return { v, online, total, local: named ? 2 : area ? 1 : 0, near: Number(v.id === destination) };
    })
    .filter((x) => x.total || x.near || x.local);
  ranked.sort(
    (a, b) =>
      b.local - a.local ||
      Number(!!b.online) - Number(!!a.online) ||
      Number(!!b.total) - Number(!!a.total) ||
      b.near - a.near ||
      b.online - a.online ||
      b.total - a.total ||
      a.v.id.localeCompare(b.v.id),
  );
  if (!ranked.length) {
    // No matching supply yet. Queue in one configured zone, preferring historical demand for this service.
    if (!candidates.length) throw new Failure(409, 'dispatchZone');
    const pending = await c.query(
      'SELECT origin FROM orders WHERE kind=$1 AND origin=ANY($2::uuid[]) GROUP BY origin ORDER BY count(*) DESC,origin LIMIT 1',
      [input.kind, candidates.map((v) => v.id)],
    );
    return pending.rows[0]?.origin ?? candidates[0].id;
  }
  return ranked[0].v.id;
}
