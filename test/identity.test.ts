import { it, expect } from 'vitest';
import sharp from 'sharp';
import {
  admin,
  a,
  b,
  post,
  get,
  db,
  register,
  driver,
  bid,
  choose,
  order,
  common,
  pickup,
  type Agent,
} from './offer-fixture.js';
import { sample, verify } from './identity-fixture.js';

const submit = (data: string, previous: string | null = null, kind = 'identity') => ({
  kind,
  data,
  previous,
  attempt: crypto.randomUUID(),
});
const inspect = (id: string, who = admin) => post(who, 'admin/identity/inspect', { id });
const approve = (id: string, validUntil = '2099-01-01', who = admin) =>
  post(who, 'admin/identity/decision', { id, action: 'approve', reason: 'matched', validUntil });
const revoke = (id: string) =>
  post(admin, 'admin/identity/decision', { id, action: 'revoke', reason: 'withdrawn' });
const grant = (on: boolean) => db.pool.query("UPDATE accounts SET can_identity=$1 WHERE role='admin'", [on]);
const state = async (client: Agent) => (await get(client, 'me').expect(200)).body.verification;
it('rejects forged, oversized and truncated uploads, isolates images and fails closed on audit failure', async () => {
  const data = await sample();
  for (const s of ['YWJj', data.slice(0, 80), Buffer.alloc(2097153).toString('base64')])
    await post(a, 'identity', submit(s)).expect(400);
  await post(a, 'identity', submit(data, null, 'license')).expect(403);
  const input = submit(data);
  const pair = await Promise.all([
    post(a, 'identity', input).expect(200),
    post(a, 'identity', input).expect(200),
  ]);
  const { id } = pair[0].body;
  expect(pair[1].body.id).toBe(id);
  await post(a, 'identity', { ...input, previous: id }).expect(409);
  expect(await state(a)).toBe('pending');
  await post(b, 'identity/inspect', { id }).expect(404);
  await inspect(id).expect(403);
  await get(admin, 'admin/identity').expect(403);
  await grant(true);
  await approve(id).expect(409);
  await inspect(id).expect(200);
  await grant(false);
  await inspect(id).expect(403);
  await approve(id).expect(403);
  await grant(true);
  await db.pool.query("ALTER TABLE identity_audit ADD CONSTRAINT broken CHECK(action!='inspect') NOT VALID");
  try {
    const res = await inspect(id).expect(503);
    expect(res.body.data).toBeUndefined();
  } finally {
    await db.pool.query('ALTER TABLE identity_audit DROP CONSTRAINT broken');
  }
  const res = await post(a, 'identity/inspect', { id }).expect(200);
  expect(res.headers['cache-control']).toContain('no-store');
  const jpeg = Buffer.from(res.body.data, 'base64');
  const meta = await sharp(jpeg).metadata();
  expect(meta.format).toBe('jpeg');
  expect(meta.exif).toBeUndefined();
  const row = (await db.pool.query('SELECT encrypted FROM identity_documents WHERE id=$1', [id])).rows[0];
  expect(row.encrypted.includes(jpeg)).toBe(false);
  expect(
    (
      await db.pool.query('SELECT action FROM identity_audit WHERE document_id=$1 ORDER BY id', [id])
    ).rows.map((x) => x.action),
  ).toEqual(['submit', 'inspect', 'inspect']);
  expect(Object.keys((await get(admin, 'admin/identity')).body.rows[0])).not.toContain('encrypted');
});
it('serializes replacement and decisions across sessions and never restores an older approval', async () => {
  const newAccount = await register();
  const client = newAccount.client;
  const first = (await post(client, 'identity', submit(await sample())).expect(200)).body.id;
  await grant(true);
  await inspect(first).expect(200);
  const data = await sample();
  const pair = await Promise.all([
    post(client, 'identity', submit(data, first)),
    post(client, 'identity', submit(data, first)),
  ]);
  expect(pair.map((x) => x.status).sort()).toEqual([200, 409]);
  const id = pair.find((x) => x.status === 200)!.body.id;
  await approve(first).expect(409);
  await inspect(first).expect(409);
  const other = await register();
  await db.pool.query("UPDATE accounts SET role='admin',recovery_hash=null,can_identity=true WHERE id=$1", [
    other.id,
  ]);
  await inspect(id).expect(200);
  await inspect(id, other.client).expect(200);
  await approve(id, '2020-01-01').expect(400);
  const decisions = await Promise.all([approve(id), approve(id, '2099-01-01', other.client)]);
  expect(decisions.map((x) => x.status).sort()).toEqual([200, 409]);
  await approve(id, '2099-01-01', decisions[0].status === 200 ? admin : other.client).expect(200);
  expect(
    (await db.pool.query("SELECT FROM identity_audit WHERE document_id=$1 AND action='approve'", [id]))
      .rowCount,
  ).toBe(1);
  const next = (await post(client, 'identity', submit(data, id)).expect(200)).body.id;
  expect(await state(client)).toBe('verified');
  await inspect(next).expect(200);
  await approve(next).expect(200);
  await revoke(next).expect(200);
  await revoke(next).expect(200);
  expect(await state(client)).toBe('unverified');
  await inspect(id).expect(409);
  const { migrate } = await import('../src/migrations.js');
  await migrate();
  expect(
    (
      await db.pool.query('SELECT count(*)::int AS n FROM identity_documents WHERE owner_id=$1', [
        newAccount.id,
      ])
    ).rows[0].n,
  ).toBe(3);
  expect(
    (await db.pool.query("SELECT FROM identity_audit WHERE document_id=$1 AND action='revoke'", [next]))
      .rowCount,
  ).toBe(1);
  await expect(db.pool.query('DELETE FROM identity_audit WHERE document_id=$1', [next])).rejects.toThrow(
    'Immutable',
  );
});
it('rechecks high purchases and amendments at expiry and revocation while preserving the original commitment', async () => {
  const d = await driver();
  const products = [{ name: 'لبن', quantity: 1 }];
  const shopping = {
    ...common,
    destination: pickup,
    kind: 'shopping',
    products,
    alternatives: 'ask',
    shop: '',
    funding: 'driver',
    budgetPiasters: 50000,
  };
  const id = await order(b, {}, shopping);
  const offer = (await bid(d.client, id).expect(200)).body;
  await choose(b, id, offer).expect(200);
  const act = (who: Agent, version: number, action: string, extra = {}) =>
    post(who, 'orders/' + id + '/actions', { version, action, ...extra });
  await act(d.client, 0, 'arrive').expect(200);
  const proposal = { lines: products, limitPiasters: 51000 };
  await act(d.client, 1, 'propose', proposal).expect(403);
  const doc = await verify(db.pool, b, admin);
  await act(d.client, 1, 'propose', proposal).expect(200);
  await db.pool.query(
    `CREATE OR REPLACE FUNCTION identity_now() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$ SELECT '2099-01-01 22:00:00Z'::timestamptz $$`,
  );
  try {
    expect(await state(b)).toBe('unverified');
    await act(b, 2, 'approve', { proposalVersion: 2 }).expect(403);
  } finally {
    await db.pool.query(
      'CREATE OR REPLACE FUNCTION identity_now() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$ SELECT clock_timestamp() $$',
    );
  }
  await act(b, 2, 'approve', { proposalVersion: 2 }).expect(200);
  await revoke(doc).expect(200);
  await act(d.client, 3, 'purchase', { proposalVersion: 2, costPiasters: 51000 }).expect(403);
  await act(d.client, 3, 'purchase', { proposalVersion: 2, costPiasters: 50000 }).expect(200);
  await act(d.client, 4, 'complete').expect(200);
});

it('allows fulfillment of a confirmed high budget after withdrawal but refuses a new high order', async () => {
  const { client } = await register();
  const d = await driver();
  const doc = await verify(db.pool, client, admin);
  const shopping = {
    ...common,
    destination: pickup,
    kind: 'shopping',
    products: [{ name: 'أرز', quantity: 2 }],
    alternatives: 'ask',
    shop: '',
    funding: 'driver',
    budgetPiasters: 56000,
  };
  const id = await order(client, {}, shopping);
  const offer = (await bid(d.client, id).expect(200)).body;
  await choose(client, id, offer).expect(200);
  await revoke(doc).expect(200);
  await post(client, 'orders', shopping).set('Idempotency-Key', crypto.randomUUID()).expect(403);
  const run = (version: number, action: string, extra = {}) =>
    post(d.client, 'orders/' + id + '/actions', { version, action, ...extra }).expect(200);
  await run(0, 'arrive');
  await run(1, 'purchase', { proposalVersion: null, costPiasters: 56000 });
  await run(2, 'complete');
  expect((await db.pool.query('SELECT status FROM orders WHERE id=$1', [id])).rows[0].status).toBe(
    'completed',
  );
});
