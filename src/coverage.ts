import { z } from 'zod';
import type { PoolClient } from 'pg';
import { transaction } from './db.js';
import { Failure } from './security.js';

const text = z.string().trim().min(1).max(75);
const flag = z.boolean();
const amount = z.int().min(0).max(100000000);
const positive = amount.min(1);
const byKind = <T extends z.ZodType>(field: T) =>
  z.strictObject({ ride: field, parcel: field, shopping: field });
const policy = z
  .strictObject({
    commissionPiasters: byKind(amount),
    enabled: byKind(flag),
    serviceMinutes: byKind(positive),
    freeDays: amount.max(36500),
    debtLimit: positive,
    purchaseVerificationLimit: amount,
    purchaseMax: positive.min(100).max(10000000),
    offerMinutes: positive,
    directMinutes: positive,
    transferMinutes: amount,
    latenessMinutes: amount,
    temporaryVillageMinutes: amount,
    updatedAt: z.int(),
    freeFrom: z.int(),
  })
  .refine((p) => p.purchaseVerificationLimit <= p.purchaseMax);
const village = z.strictObject({ id: z.uuid(), name: text, area: text, enabled: flag, restricted: flag });
const route = z
  .strictObject({ from: z.uuid(), to: z.uuid(), enabled: flag })
  .describe('One direction from origin to destination. Equal IDs control travel inside the village.');
const base = { version: z.int().nonnegative(), reason: z.string().trim().min(1).max(300) };
export const change = z.discriminatedUnion('kind', [
  z.strictObject({ ...base, kind: z.literal('village'), data: village }),
  z.strictObject({ ...base, kind: z.literal('region'), data: z.strictObject({ area: text, enabled: flag }) }),
  z.strictObject({ ...base, kind: z.literal('route'), data: route }),
  z.strictObject({ ...base, kind: z.literal('policy'), data: policy }),
]);
export const coverageSchema = z.object({
  version: z.int(),
  policy,
  villages: z.array(village),
  routes: z.array(route),
  pausedRegions: z.array(text),
});
export type Coverage = z.infer<typeof coverageSchema>;
export function villageKey(s: string) {
  return s
    .normalize('NFKC')
    .trim()
    .replace(/[\u064B-\u065F\u0640]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/\s+/g, ' ')
    .toLocaleLowerCase('ar');
}
// Every admin mutation locks this same row exclusively before changing any coverage data.
export async function coverage(c: PoolClient, pair?: [string, string]): Promise<Coverage> {
  const config = (await c.query('SELECT version,policy FROM service_config FOR SHARE')).rows[0];
  const villages = (
    await c.query(
      'SELECT id,name,area,enabled,restricted FROM villages WHERE ($1::uuid[] IS NULL OR id=ANY($1)) ORDER BY name',
      [pair ?? null],
    )
  ).rows;
  const routes = (
    await c.query(
      'SELECT origin AS "from",destination AS "to",enabled FROM corridors WHERE ($1::uuid IS NULL OR (origin=$1 AND destination=$2)) ORDER BY origin,destination',
      [pair?.[0] ?? null, pair?.[1] ?? null],
    )
  ).rows;
  const pausedRegions = (await c.query('SELECT name FROM regions WHERE NOT enabled')).rows.map((r) => r.name);
  return { ...config, villages, routes, pausedRegions };
}
export function checkRoute(state: Coverage, from: string, to: string | null) {
  const [a, b] = [from, to].map((id) => state.villages.find((v) => v.id === id));
  if (to === null) {
    if (!a?.enabled || state.pausedRegions.includes(a.area)) throw new Failure(409, 'village');
    return [a, null] as const;
  }
  if (
    !a ||
    !b ||
    !a.enabled ||
    !b.enabled ||
    state.pausedRegions.includes(a.area) ||
    state.pausedRegions.includes(b.area)
  )
    throw new Failure(409, 'village');
  const rule = state.routes.find((r) => r.from === from && r.to === to);
  if (!(rule?.enabled ?? (from === to || (!a.restricted && !b.restricted)))) throw new Failure(409, 'route');
  return [a, b] as const;
}
export async function configure(actor: string, input: z.infer<typeof change>) {
  try {
    return await transaction(async (c) => {
      const current = (
        await c.query('SELECT * FROM service_config WHERE version=$1 FOR UPDATE', [input.version])
      ).rows[0];
      if (!current) throw new Failure(409, 'stale');
      let next = current.policy;
      switch (input.kind) {
        case 'policy': {
          const now = Date.now();
          next = {
            ...input.data,
            updatedAt: now,
            freeFrom: input.data.freeDays === current.policy.freeDays ? current.policy.freeFrom : now,
          };
          break;
        }
        case 'village': {
          const v = input.data;
          if (!villageKey(v.name)) throw new Failure(400, 'input');
          await c.query('INSERT INTO regions(name) VALUES($1) ON CONFLICT DO NOTHING', [v.area]);
          await c.query(
            `INSERT INTO villages(id,name,name_key,area,enabled,restricted) VALUES($1,$2,$3,$4,$5,$6)
 ON CONFLICT(id) DO UPDATE SET name=$2,name_key=$3,area=$4,enabled=$5,restricted=$6`,
            [v.id, v.name, villageKey(v.name), v.area, v.enabled, v.restricted],
          );
          break;
        }
        case 'region': {
          const changed = await c.query('UPDATE regions SET enabled=$2 WHERE name=$1', [
            input.data.area,
            input.data.enabled,
          ]);
          if (!changed.rowCount) throw new Failure(400, 'input');
          break;
        }
        case 'route': {
          const r = input.data;
          await c.query(
            'INSERT INTO corridors VALUES($1,$2,$3) ON CONFLICT(origin,destination) DO UPDATE SET enabled=$3',
            [r.from, r.to, r.enabled],
          );
          break;
        }
      }
      await c.query('UPDATE service_config SET version=version+1,policy=$1', [next]);
      await c.query('INSERT INTO coverage_changes(version,actor,change) VALUES($1,$2,$3)', [
        input.version + 1,
        actor,
        input,
      ]);
      return coverage(c);
    });
  } catch (e) {
    if ((e as { code?: string }).code === '23505') throw new Failure(409, 'villageName');
    if ((e as { code?: string }).code === '23503') throw new Failure(400, 'input');
    throw e;
  }
}
