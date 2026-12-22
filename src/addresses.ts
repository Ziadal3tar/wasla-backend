import { z } from 'zod';
import { pool } from './db.js';
import { Failure } from './security.js';

// Only this general area may appear before assignment. Door details belong in private fields.
export const place = z.string().trim().min(1).max(150);
export const addressFields = {
  street: z.string().trim().min(1).max(200),
  notes: z.string().trim().max(250),
  landmark: z.string().trim().min(1).max(100),
};
export const addressInput = z.strictObject({
  label: z.string().trim().min(1).max(50),
  villageId: z.uuid().nullish(),
  village: place.optional(),
  street: addressFields.street.or(z.literal('')).default(''),
  landmark: addressFields.landmark.or(z.literal('')).default(''),
  notes: addressFields.notes.default(''),
});
export const savedAddress = addressInput.extend({ id: z.uuid(), village: z.string(), area: z.string() });

const projection = `SELECT s.id,s.label,s.street,s.notes,s.landmark,s.village_id AS "villageId",coalesce(v.name,s.custom_place) AS village,coalesce(v.area,'') AS area
 FROM saved_addresses s LEFT JOIN villages v ON v.id=s.village_id`;
export async function addresses(owner: string) {
  return (await pool.query(projection + ' WHERE s.owner_id=$1 ORDER BY s.label,s.id', [owner])).rows;
}
export async function saveAddress(owner: string, input: z.infer<typeof addressInput>, id?: string) {
  if (!input.villageId && !input.village) throw new Failure(400, 'addressVillage');
  const args = [
    owner,
    input.villageId,
    input.label,
    input.street,
    input.landmark,
    input.notes,
    input.villageId ? null : input.village,
  ];
  const sql = id
    ? 'UPDATE saved_addresses SET village_id=$2,label=$3,street=$4,landmark=$5,notes=$6,custom_place=$7 WHERE owner_id=$1 AND id=$8'
    : 'INSERT INTO saved_addresses(owner_id,village_id,label,street,landmark,notes,custom_place) VALUES($1,$2,$3,$4,$5,$6,$7)';
  try {
    const result = await pool.query(sql + ' RETURNING id', id ? [...args, id] : args);
    if (!result.rowCount) throw new Failure(404, 'addressMissing');
    return result.rows[0];
  } catch (e) {
    if ((e as { code?: string }).code === '23503') throw new Failure(400, 'addressVillage');
    throw e;
  }
}
export async function removeAddress(owner: string, id: string) {
  const result = await pool.query('DELETE FROM saved_addresses WHERE owner_id=$1 AND id=$2 RETURNING id', [
    owner,
    id,
  ]);
  if (!result.rowCount) throw new Failure(404, 'addressMissing');
  return result.rows[0];
}
