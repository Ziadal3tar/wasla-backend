import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { pool, env, transaction, portfolio, raw, tour } from './db.js';
import { Failure } from './security.js';

export const policy = z.strictObject({
  version: z.int().positive(),
  minutes: z.int().min(1).max(1440),
  services: z.int().min(1).max(100000),
  reviewers: z.int().min(2).max(1000),
  minimum: z.int().min(10).max(50).describe('Rating in tenths'),
  identity: z.boolean(),
});
export async function settings(actor: string, next?: z.infer<typeof policy>) {
  if (next) {
    const result = await pool.query(
      `INSERT INTO trust_policy(version,minutes,services,reviewers,minimum,identity,actor)
   SELECT $1::int+1,$2,$3,$4,$5,$6,$7 WHERE $1=(SELECT max(version) FROM trust_policy)
   ON CONFLICT DO NOTHING`,
      [next.version, next.minutes, next.services, next.reviewers, next.minimum, next.identity, actor],
    );
    if (!result.rowCount) throw new Failure(409, 'stalePolicy');
  }
  return policy.parse(
    (
      await pool.query(
        'SELECT version,minutes,services,reviewers,minimum,identity FROM trust_policy ORDER BY version DESC LIMIT 1',
      )
    ).rows[0],
  );
}

export type TrustRow = {
  experience: number | null;
  verified: boolean;
  reviewers: number | null;
  mean: number | null;
  required: number;
  minimum: number;
};
export const badges = z.strictObject({
  experience: z.int().nullable(),
  verified: z.boolean(),
  excellent: z.strictObject({ minimum: z.number(), required: z.int() }).nullable(),
});
export function awards(row: TrustRow) {
  const required = Math.max(row.required, env.RATING_MIN_REVIEWERS);
  return {
    experience: row.experience,
    verified: row.verified,
    excellent:
      row.reviewers !== null && row.reviewers >= required && row.mean !== null && row.mean * 10 >= row.minimum
        ? { minimum: row.minimum / 10, required }
        : null,
  };
}

const hash = (token: string) => createHash('sha256').update(token).digest();
export const tokenInput = z.strictObject({ token: z.string().regex(/^[a-zA-Z0-9_-]{43}$/) });
export const visitor = z.strictObject({
  kind: z.enum(['ride', 'parcel', 'shopping']),
  phase: z.enum(['assigned', 'arrived', 'started', 'collected', 'purchased', 'review', 'completed']),
  driver: z.string(),
  vehicle: z.string(),
  destination: z.string(),
  startedAt: z.iso.datetime().nullable(),
});
export const preview = z.object({ data: visitor, minutes: z.int(), expiresAt: z.iso.datetime().nullable() });
export const shared = z.strictObject({ data: visitor, expiresAt: z.iso.datetime(), remainingMs: z.int() });

// Never project raw profile text, contact JSON or order details into the response.
const fields = `o.kind,o.execution->>'phase' AS phase,o.driver_contact->>'driver' AS driver,
 o.driver_contact->>'vehicle' AS vehicle,CASE WHEN o.destination IS NULL THEN 'وجهة مخصصة' ELSE o.details->'destination'->>'village' END AS destination,
 (SELECT min(happened_at) FROM order_events WHERE order_id=o.id AND actor='driver' AND command->>'action'='start') AS started`;
function publicView(row: {
  kind: string;
  phase: string;
  driver: string;
  vehicle: string;
  destination: string;
  started: Date | null;
}) {
  const first = (row.driver ?? '').trim().split(/\s+/)[0];
  const allowed = new Set([
    'سيارة',
    'موتوسيكل',
    'تروسيكل',
    'دراجة',
    'نارية',
    'سياره',
    'توك',
    'تاكسي',
    'فان',
    'ملاكي',
    'سيدان',
    'بيضاء',
    'أبيض',
    'سوداء',
    'أسود',
    'حمراء',
    'أحمر',
    'فضي',
    'فضية',
    'زرقاء',
    'أزرق',
    'تويوتا',
    'كورولا',
    'هيونداي',
    'كيا',
    'نيسان',
    'فيات',
  ]);
  const vehicle = (row.vehicle ?? '')
    .split(/\s+/)
    .filter((word) => allowed.has(word))
    .slice(0, 4)
    .join(' ');
  return visitor.parse({
    kind: row.kind,
    phase: row.phase,
    driver: /^\p{L}{2,24}$/u.test(first) ? first : 'سائق وصلة',
    vehicle: vehicle || 'المركبة غير محددة للعرض',
    destination: row.destination,
    startedAt: row.started?.toISOString() ?? null,
  });
}

export async function manageShare(owner: string, id: number, action?: 'issue' | 'revoke') {
  return transaction(async (c) => {
    const row = (
      await c.query(
        `SELECT o.status,${fields},p.minutes,
   CASE WHEN s.expires_at>share_now() THEN s.expires_at END AS expiry
   FROM orders o CROSS JOIN (SELECT minutes FROM trust_policy ORDER BY version DESC LIMIT 1) p
   LEFT JOIN order_shares s ON s.order_id=o.id WHERE o.id=$1 AND o.owner_id=$2 FOR UPDATE OF o`,
        [id, owner],
      )
    ).rows[0];
    if (!row) throw new Failure(404, 'missing');
    if (action === 'revoke') {
      await c.query('DELETE FROM order_shares WHERE order_id=$1', [id]);
      if (portfolio && (await c.query("SELECT to_regclass('public.portfolio_shares') AS name")).rows[0].name)
        await c.query('DELETE FROM public.portfolio_shares WHERE workspace=$1 AND order_id=$2', [
          tour.getStore(),
          id,
        ]);
      return { ok: true };
    }
    if (row.status !== 'assigned' && (action || row.status !== 'completed'))
      throw new Failure(409, 'shareClosed');
    const data = publicView(row);
    if (!action) return { data, minutes: row.minutes, expiresAt: row.expiry?.toISOString() ?? null };
    const token = randomBytes(32).toString('base64url');
    const deadline = portfolio
      ? 'LEAST(share_now()+make_interval(mins=>$3), (SELECT until FROM public.portfolio_tours WHERE name=$4))'
      : 'share_now()+make_interval(mins=>$3)';
    const saved = await c.query(
      `INSERT INTO order_shares(order_id,digest,expires_at)
    VALUES($1,$2,${deadline})
    ON CONFLICT(order_id) DO UPDATE SET digest=excluded.digest,expires_at=excluded.expires_at RETURNING expires_at`,
      [id, hash(token), row.minutes, ...(portfolio ? [tour.getStore()] : [])],
    );
    if (portfolio) {
      // Only a digest routes the anonymous reader. The tour's order_shares remains authoritative.
      await c.query('SELECT pg_advisory_xact_lock(723115)');
      await c.query(`CREATE TABLE IF NOT EXISTS public.portfolio_shares(
        workspace text REFERENCES public.portfolio_tours(name) ON DELETE CASCADE,
        order_id integer NOT NULL, digest bytea UNIQUE NOT NULL, PRIMARY KEY(workspace,order_id))`);
      await c.query(
        `INSERT INTO public.portfolio_shares VALUES ($1,$2,$3)
        ON CONFLICT(workspace,order_id) DO UPDATE SET digest=excluded.digest`,
        [tour.getStore(), id, hash(token)],
      );
    }
    return { data, minutes: row.minutes, expiresAt: saved.rows[0].expires_at.toISOString(), token };
  });
}
export async function readShare(token: string) {
  if (!portfolio) return publicShare(token);
  if (!(await raw.query("SELECT to_regclass('public.portfolio_shares') AS table_name")).rows[0].table_name)
    throw new Failure(404, 'shareClosed');
  const space = (
    await raw.query(
      'SELECT workspace FROM public.portfolio_shares s JOIN public.portfolio_tours t ON t.name=s.workspace WHERE s.digest=$1 AND t.until>clock_timestamp()',
      [hash(token)],
    )
  ).rows[0]?.workspace;
  if (!space) throw new Failure(404, 'shareClosed');
  return tour.run(space, () => publicShare(token));
}
async function publicShare(token: string) {
  const row = (
    await pool.query(
      `SELECT ${fields},s.expires_at,
  floor(extract(epoch FROM s.expires_at-share_now())*1000)::int AS remaining
  FROM order_shares s JOIN orders o ON o.id=s.order_id
  WHERE s.digest=$1 AND s.expires_at>share_now() AND o.status IN ('assigned','completed')`,
      [hash(token)],
    )
  ).rows[0];
  if (!row || row.remaining <= 0) throw new Failure(404, 'shareClosed');
  return shared.parse({
    data: publicView(row),
    expiresAt: row.expires_at.toISOString(),
    remainingMs: row.remaining,
  });
}
