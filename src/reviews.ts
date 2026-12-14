import type { PoolClient } from 'pg';
import { z } from 'zod';
import { villageKey } from './coverage.js';
import { transaction } from './db.js';
import { Failure, name, phone, view } from './security.js';
export const application = z.strictObject({
  name,
  village: z.string().trim().min(1).max(75),
  vehicle: z.string().trim().min(1).max(120),
  services: z
    .array(z.enum(['ride', 'shopping', 'parcel']))
    .min(1)
    .max(3)
    .refine((items) => new Set(items).size === items.length),
  payments: z
    .array(z.enum(['cash', 'wallet']))
    .min(1)
    .max(2)
    .refine((items) => new Set(items).size === items.length),
  walletPhone: phone.optional().describe('Driver-declared wallet number. Ownership is not verified.'),
  document: z
    .boolean()
    .optional()
    .default(false)
    .transform(() => false),
});
export const decision = z.strictObject({
  id: z.uuid(),
  version: z.int().nonnegative(),
  reason: z.string().trim().min(1).max(500),
  kind: z.enum(['driver', 'change', 'account']),
  status: z.enum(['approved', 'rejected', 'needs-info', 'reviewing', 'suspended', 'active']),
});
const transitions: Record<string, string[]> = {
  waiting: ['reviewing', 'approved', 'needs-info', 'rejected'],
  reviewing: ['approved', 'needs-info', 'rejected'],
  approved: ['suspended'],
  suspended: ['approved'],
};
export function decide(actor: string, input: z.infer<typeof decision>) {
  return transaction(async (c) => (await decideIn(c, actor, input)).user);
}
export async function decideIn(c: PoolClient, actor: string, input: z.infer<typeof decision>) {
  const { id, version, reason, kind, status } = input;
  const row = (
    await c.query("SELECT * FROM accounts WHERE id=$1 AND version=$2 AND role='customer' FOR UPDATE", [
      id,
      version,
    ])
  ).rows[0];
  if (!row) throw new Failure(409, 'stale');
  if (kind === 'account' && status === (row.suspended ? 'active' : 'suspended')) {
    row.suspended = !row.suspended;
    if (row.suspended) await c.query('DELETE FROM sessions WHERE account_id=$1', [id]);
  } else if (kind === 'driver' && transitions[row.driver_status]?.includes(status)) {
    row.driver_status = status;
    row.review_note = reason;
  } else if (
    kind === 'change' &&
    row.driver_status === 'approved' &&
    row.change_request?.status === 'pending' &&
    ['approved', 'needs-info', 'rejected'].includes(status)
  ) {
    if (status === 'approved') row.profile = row.change_request.data;
    row.change_request = { ...row.change_request, status, reason };
  } else throw new Failure(409, 'stale');
  if (status === 'approved' && (kind === 'change' || !row.home_village)) {
    const village = (
      await c.query('SELECT v.id,v.name FROM villages v JOIN regions r ON r.name=v.area WHERE v.name_key=$1 AND v.enabled AND r.enabled FOR SHARE', [
        villageKey(row.profile.village),
      ])
    ).rows[0];
    if (!village) throw new Failure(409, 'village');
    row.home_village = village.id;
    row.profile.village = village.name;
  }
  const result = await c.query(
    `UPDATE accounts SET suspended=$2,driver_status=$3,review_note=$4,
 profile=$5,change_request=$6,home_village=$7,available=$8,version=version+1 WHERE id=$1 RETURNING *,identity_status(id) AS effective`,
    [
      id,
      row.suspended,
      row.driver_status,
      row.review_note,
      row.profile,
      row.change_request,
      row.home_village,
      row.available && !row.suspended && row.driver_status === 'approved',
    ],
  );
  const history = await c.query(
    'INSERT INTO decisions(actor,target,action,reason) VALUES($1,$2,$3,$4) RETURNING id',
    [actor, id, kind + ':' + status, reason],
  );
  return { user: view(result.rows[0]), decisionId: history.rows[0].id };
}
