import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { image, encodedImage } from './private-image.js';
import { z } from 'zod';
import { pool, transaction } from './db.js';
import { Failure } from './security.js';

const reason = z.string().trim().min(1).max(400);
const number = z.int().min(1).max(2147483647);
const reference = z
  .string()
  .trim()
  .max(100)
  .regex(/^[\p{L}\p{N} ._\/-]+$/u)
  .nullable();
export const methodInput = z.strictObject({
  channel: z.enum(['bank', 'wallet']),
  destination: z
    .string()
    .trim()
    .min(4)
    .max(80)
    .regex(/^[a-zA-Z0-9 -]+$/),
  label: reason,
});
export const submission = z.strictObject({
  attempt: z.uuid(),
  methodId: number,
  kind: z.enum(['partial', 'full']),
  amount: number,
  reference,
  proof: encodedImage,
});
export const decision = z.union([
  z.strictObject({
    approved: z.literal(true),
    confirmed: z.literal(true),
    reason,
    verifiedReference: reference,
  }),
  z.strictObject({ approved: z.literal(false), reason }),
]);
export const correction = z.strictObject({
  attempt: z.uuid(),
  source: z.enum(['commission', 'payment']),
  id: number,
  amount: z
    .int()
    .min(-100000000)
    .max(100000000)
    .refine((n) => n !== 0),
  reason,
});
export const page = z.coerce.number().int().min(0).max(10000000).default(0);
export const search = z.strictObject({
  page,
  q: z.string().trim().max(100).default(''),
  number: z.coerce.number().int().min(1).max(2147483647).optional(),
  status: z.enum(['pending', 'approved', 'rejected']).optional(),
});
const batch = 10;
function paginate<T>(rows: T[]) {
  return { rows: rows.slice(0, batch), more: rows.length > batch };
}
// pg returns bigint aggregates as strings. Never round a balance when serializing it.
function piasters(value: string) {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new Failure(503, 'unavailable');
  return n;
}
function totals(row: Record<string, string>) {
  return {
    ...row,
    commissions: piasters(row.commissions),
    paid: piasters(row.paid),
    corrections: piasters(row.corrections),
    debt: piasters(row.debt),
  };
}
const currentMethod = 'SELECT id,channel,destination,label FROM collection_methods ORDER BY id DESC LIMIT 1';
const balanceSql = `SELECT a.id,a.profile->>'name' AS name,a.phone,b.commissions,b.paid,b.corrections,b.debt,
 b.rides::int,b.parcels::int,b.shopping::int,(cfg.policy->>'debtLimit')::int AS "limit"
 FROM driver_balances b JOIN accounts a ON a.id=b.driver_id CROSS JOIN service_config cfg`;
const settleSql = `SELECT s.id,s.driver_id AS "driverId",a.profile->>'name' AS name,s.amount_piasters AS amount,s.reference,s.kind,
 s.submitted_at AS "submittedAt", m.label,m.channel,m.destination,d.reason,d.actor,d.decided_at AS "decidedAt",d.transfer_key AS "verifiedReference",
 CASE WHEN d.approved THEN 'approved' WHEN NOT d.approved THEN 'rejected' ELSE 'pending' END AS status
 FROM settlements s JOIN collection_methods m ON m.id=s.method_id JOIN accounts a ON a.id=s.driver_id
 LEFT JOIN settlement_decisions d ON d.settlement_id=s.id`;
const matches =
  "(a.phone LIKE '%'||$1||'%' OR strpos(lower(a.profile->>'name'),lower($1))>0 OR a.id::text=$1)";

export async function listDrivers(input: z.infer<typeof search>) {
  const result = await pool.query(balanceSql + ' WHERE ' + matches + ' ORDER BY a.phone LIMIT 11 OFFSET $2', [
    input.q,
    input.page * batch,
  ]);
  return { ...paginate(result.rows.map(totals)), method: (await pool.query(currentMethod)).rows[0] ?? null };
}
export async function listSettlements(input: z.infer<typeof search>) {
  const result = await pool.query(
    'SELECT * FROM (' +
      settleSql +
      ' WHERE ' +
      matches +
      ' AND ($2::integer IS NULL OR s.id=$2)) t WHERE ($3::text IS NULL OR status=$3) ORDER BY id DESC LIMIT 11 OFFSET $4',
    [input.q, input.number ?? null, input.status ?? null, input.page * batch],
  );
  return paginate(result.rows);
}
export async function statement(id: string, entries: number, requests: number) {
  return transaction(async (c) => {
    await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const balance = (await c.query(balanceSql + ' WHERE a.id=$1', [id])).rows[0];
    if (!balance) throw new Failure(404, 'missing');
    const history = await c.query(
      `SELECT id,kind,posted_at AS "postedAt",amount,service,actor,reason,commission_id AS "commissionId",settlement_id AS "settlementId"
  FROM finance_entries WHERE driver_id=$1 ORDER BY posted_at DESC,kind,id DESC LIMIT 11 OFFSET $2`,
      [id, entries * batch],
    );
    const records = await c.query(settleSql + ' WHERE s.driver_id=$1 ORDER BY s.id DESC LIMIT 11 OFFSET $2', [
      id,
      requests * batch,
    ]);
    return {
      balance: totals(balance),
      entries: paginate(history.rows),
      settlements: paginate(records.rows),
      method: (await c.query(currentMethod)).rows[0] ?? null,
    };
  });
}
export async function detail(id: number) {
  return transaction(async (c) => {
    await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const row = (await c.query(settleSql + ' WHERE s.id=$1', [id])).rows[0];
    if (!row) throw new Failure(404, 'missing');
    return {
      settlement: row,
      balance: totals((await c.query(balanceSql + ' WHERE a.id=$1', [row.driverId])).rows[0]),
    };
  });
}
export async function method(actor: string, input: z.infer<typeof methodInput>) {
  const key = normalize(input.destination);
  if (key.length < 4) throw new Failure(400, 'input');
  return (
    await pool.query(
      'INSERT INTO collection_methods(actor,channel,destination,label) VALUES($1,$2,$3,$4) RETURNING id',
      [actor, input.channel, input.destination, input.label],
    )
  ).rows[0];
}
export async function proof(id: number, user: { id: string; role: string }) {
  const result = await pool.query('SELECT proof FROM settlements WHERE id=$1 AND (driver_id=$2 OR $3)', [
    id,
    user.id,
    user.role === 'admin',
  ]);
  if (!result.rowCount) throw new Failure(404, 'missing');
  return result.rows[0].proof as Buffer;
}

async function lockDriver(c: PoolClient, id: string) {
  const result = await c.query(
    "SELECT id FROM accounts WHERE id=$1 AND driver_status IN ('approved','suspended') FOR UPDATE",
    [id],
  );
  if (!result.rowCount) throw new Failure(403, 'forbidden');
}
export async function currentDebt(c: PoolClient, id: string) {
  return piasters((await c.query('SELECT debt FROM driver_balances WHERE driver_id=$1', [id])).rows[0].debt);
}
export async function requestSettlement(driver: string, input: z.infer<typeof submission>) {
  const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  const bytes = await image(input.proof);
  return transaction(async (c) => {
    await lockDriver(c, driver);
    const duplicate = (
      await c.query('SELECT id,fingerprint FROM settlements WHERE driver_id=$1 AND attempt=$2', [
        driver,
        input.attempt,
      ])
    ).rows[0];
    if (duplicate) {
      if (duplicate.fingerprint !== fingerprint) throw new Failure(409, 'keyConflict');
      return { id: duplicate.id };
    }
    if ((await c.query(currentMethod)).rows[0]?.id !== input.methodId)
      throw new Failure(409, 'methodChanged');
    const total = await currentDebt(c, driver);
    if (input.kind === 'full' ? input.amount !== total : input.amount >= total)
      throw new Failure(409, 'settlementAmount');
    const record = await c.query(
      `INSERT INTO settlements(driver_id,attempt,fingerprint,method_id,amount_piasters,kind,reference,proof)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [driver, input.attempt, fingerprint, input.methodId, input.amount, input.kind, input.reference, bytes],
    );
    return record.rows[0];
  });
}
function destinationKey(channel: string, destination: string) {
  const normalized = normalize(destination);
  const account = channel === 'wallet' ? normalized.replace(/^(0020|20)(?=1[0125]\d{8}$)/, '0') : normalized;
  return channel + ':' + account;
}
function normalize(s: string) {
  return s
    .normalize('NFKC')
    .toUpperCase()
    .replace(/[٠-٩۰-۹]/g, (d) => String(d.charCodeAt(0) % 16))
    .replace(/[ ._\/-]/g, '');
}
export async function review(actor: string, id: number, input: z.infer<typeof decision>) {
  try {
    return await transaction(async (c) => {
      const s = (
        await c.query(
          'SELECT s.driver_id,s.amount_piasters,s.reference,m.channel,m.destination FROM settlements s JOIN collection_methods m ON s.method_id=m.id WHERE s.id=$1',
          [id],
        )
      ).rows[0];
      if (!s) throw new Failure(404, 'missing');
      // Use the same lock as execution, corrections and offer confirmation, then read the latest committed debt.
      await lockDriver(c, s.driver_id);
      const key = input.approved && input.verifiedReference ? normalize(input.verifiedReference) : null;
      if (input.approved && ((s.reference && normalize(s.reference) !== key) || key === ''))
        throw new Failure(400, 'reference');
      const previous = (await c.query('SELECT * FROM settlement_decisions WHERE settlement_id=$1', [id]))
        .rows[0];
      if (previous) {
        if (
          previous.actor === actor &&
          previous.approved === input.approved &&
          previous.reason === input.reason &&
          previous.transfer_key === key
        )
          return { id };
        throw new Failure(409, 'reviewed');
      }
      if (input.approved && s.amount_piasters > (await currentDebt(c, s.driver_id)))
        throw new Failure(409, 'exceedsDebt');
      await c.query(
        'INSERT INTO settlement_decisions(settlement_id,actor,approved,reason,destination_key,transfer_key) VALUES($1,$2,$3,$4,$5,$6)',
        [id, actor, input.approved, input.reason, destinationKey(s.channel, s.destination), key],
      );
      return { id };
    });
  } catch (e) {
    if ((e as { constraint?: string }).constraint === 'one_transfer')
      throw new Failure(409, 'duplicateTransfer');
    throw e;
  }
}
export async function correct(actor: string, driver: string, input: z.infer<typeof correction>) {
  return transaction((c) => correctIn(c, actor, driver, input));
}
export async function correctIn(
  c: PoolClient,
  actor: string,
  driver: string,
  input: z.infer<typeof correction>,
) {
  await lockDriver(c, driver);
  const prior = (await c.query('SELECT * FROM finance_corrections WHERE attempt=$1', [input.attempt]))
    .rows[0];
  const commission = input.source === 'commission' ? input.id : null,
    payment = input.source === 'payment' ? input.id : null;
  if (prior) {
    if (
      prior.actor === actor &&
      prior.reason === input.reason &&
      prior.amount_piasters === input.amount &&
      prior.commission_id === commission &&
      prior.settlement_id === payment
    ) {
      const match = await c.query(
        "SELECT 1 FROM finance_entries WHERE driver_id=$1 AND kind='correction' AND id=$2",
        [driver, prior.id],
      );
      if (match.rowCount) return { id: prior.id };
    }
    throw new Failure(409, 'keyConflict');
  }
  const original = await c.query('SELECT 1 FROM finance_entries WHERE driver_id=$1 AND kind=$2 AND id=$3', [
    driver,
    input.source,
    input.id,
  ]);
  if (!original.rowCount) throw new Failure(404, 'missing');
  if ((await currentDebt(c, driver)) + input.amount < 0) throw new Failure(409, 'exceedsDebt');
  return (
    await c.query(
      'INSERT INTO finance_corrections(attempt,actor,commission_id,settlement_id,amount_piasters,reason) VALUES($1,$2,$3,$4,$5,$6) RETURNING id',
      [input.attempt, actor, commission, payment, input.amount, input.reason],
    )
  ).rows[0];
}
