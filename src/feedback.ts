import { awards, type TrustRow } from './trust.js';
import { env, pool, transaction } from './db.js';
import { Failure } from './security.js';

export type Summary = { reviewers: number | null; mean: number | null };
export function publicRating(row?: Summary) {
  if (!row?.reviewers) return null;
  return row.reviewers < env.RATING_MIN_REVIEWERS ? ('limited' as const) : row.mean;
}
export const driverName = (name: string) => (/\p{N}/u.test(name) ? 'سائق وصلة' : name);
export async function myRating(id: string) {
  const {
    rows: [row],
  } = await pool.query<TrustRow>('SELECT * FROM driver_trust WHERE id=$1', [id]);
  if (!row) throw new Failure(403, 'forbidden');
  return { rating: publicRating(row), badges: awards(row) };
}
export async function favorites(owner: string) {
  const r = await pool.query<Summary & { id: string; name: string }>(
    `SELECT a.id,a.profile->>'name' AS name,s.reviewers,s.mean
 FROM favorites f JOIN accounts a ON f.driver_id=a.id
 LEFT JOIN rating_summary s ON s.target_id=a.id AND s.target_role='driver'
 WHERE f.owner_id=$1 ORDER BY name,a.id`,
    [owner],
  );
  return r.rows.map((row) => ({ driverId: row.id, name: driverName(row.name), rating: publicRating(row) }));
}
export async function removeFavorite(owner: string, driver: string) {
  await pool.query('DELETE FROM favorites WHERE owner_id=$1 AND driver_id=$2', [owner, driver]);
  return { ok: true };
}
export function feedback(user: string, id: number, action?: { score: number } | { saved: boolean }) {
  return transaction(async (c) => {
    const order = (
      await c.query<{ owner_id: string; driver_id: string; status: string }>(
        'SELECT owner_id,driver_id,status FROM orders WHERE id=$1 AND (owner_id=$2 OR driver_id=$2) FOR UPDATE',
        [id, user],
      )
    ).rows[0];
    if (!order) throw new Failure(404, 'missing');
    if (order.status !== 'completed') throw new Failure(409, 'notCompleted');
    const owner = order.owner_id === user;
    if (action && 'saved' in action) {
      if (!owner) throw new Failure(403, 'forbidden');
      await c.query(
        action.saved
          ? 'INSERT INTO favorites(owner_id,driver_id) VALUES($1,$2) ON CONFLICT DO NOTHING'
          : 'DELETE FROM favorites WHERE owner_id=$1 AND driver_id=$2',
        [user, order.driver_id],
      );
    }
    if (action && 'score' in action) {
      await c.query(
        `INSERT INTO ratings(order_id,rater_id,target_id,target_role,score)
 VALUES($1,$2,$3,$4,$5) ON CONFLICT(order_id,rater_id) DO NOTHING`,
        [id, user, owner ? order.driver_id : order.owner_id, owner ? 'driver' : 'customer', action.score],
      );
    }
    const result = (
      await c.query<{ score: number | null; saved: boolean }>(
        `SELECT
 (SELECT score FROM ratings WHERE order_id=$1 AND rater_id=$2) AS score,
 EXISTS(SELECT FROM favorites WHERE owner_id=$2 AND driver_id=$3) AS saved`,
        [id, user, order.driver_id],
      )
    ).rows[0];
    if (action && 'score' in action && action.score !== result.score) throw new Failure(409, 'alreadyRated');
    return result;
  });
}
export async function reviewRatings(id: number) {
  return (
    await pool.query(
      `SELECT rater_id AS "raterId",target_id AS "targetId",target_role AS "targetRole",score,created_at AS "createdAt" FROM ratings WHERE order_id=$1`,
      [id],
    )
  ).rows;
}
