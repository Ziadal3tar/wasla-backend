import {verify} from './identity-fixture.js';
import { it, expect, vi } from 'vitest';
import { createHash } from 'node:crypto';
import request from 'supertest';
import {
  db,
  admin,
  a,
  b,
  get,
  post,
  driver,
  order,
  pickup,
  common,
  bid,
  choose,
  register,
  type Agent,
} from './offer-fixture.js';

const reader = (token: string) => post(request.agent(db.app), 'shared/read', { token });
const policy = async () => (await get(admin, 'admin/trust').expect(200)).body;
async function assign(client: Agent, owner = a) {
  const id = await order(owner, { destination: pickup });
  const q = (await bid(client, id).expect(200)).body;
  await choose(owner, id, q).expect(200);
  return id;
}
it('owner issues and rotates a hash-only bearer; guest sees only public fields; server time expires and revocation is final', async () => {
  const d = await driver();
  await db.pool.query(
    "UPDATE accounts SET profile=jsonb_set(profile,'{vehicle}',to_jsonb($2::text)) WHERE id=$1",
    [d.id, 'سيارة 01012345678 ملاحظة'],
  );
  const id = await order(a, { destination: { ...pickup, street: 'العنوان السري', notes: 'خاص' } });
  const path = 'orders/' + id + '/share';
  const act = (action: string, agent = a) => post(agent, path, { action });
  await act('issue').expect(409);
  const q = (await bid(d.client, id).expect(200)).body;
  await choose(a, id, q).expect(200);
  await act('issue', b).expect(404);
  await act('revoke', b).expect(404);
  await get(b, path).expect(404);
  await act('issue', d.client).expect(404);
  await reader('invalid').expect(400);
  await reader('a'.repeat(43)).expect(404);
  const before = (await get(a, path).expect(200)).body;
  expect(before.expiresAt).toBeNull();
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const issued = (await act('issue').expect(200)).body;
    expect(typeof issued.token === 'string' && issued.token.length === 43).toBe(true);
    const data = (await db.pool.query('SELECT * FROM order_shares WHERE order_id=$1', [id])).rows[0];
    expect(Object.keys(data).sort()).toEqual(['digest', 'expires_at', 'order_id']);
    expect(data.digest.equals(createHash('sha256').update(issued.token).digest())).toBe(true);
    expect((await get(a, path)).body.token === undefined).toBe(true);
    const guest = await reader(issued.token).expect(200);
    expect(guest.headers['cache-control']).toBe('no-store');
    expect(Object.keys(guest.body).sort()).toEqual(['data', 'expiresAt', 'remainingMs']);
    expect(guest.body.data).toEqual({
      kind: 'ride',
      phase: 'assigned',
      startedAt: null,
      destination: pickup.village,
      driver: 'سائق',
      vehicle: 'سيارة',
    });
    expect(guest.body.data).toEqual(before.data);
    const config = await policy();
    await post(admin, 'admin/trust', { ...config, minutes: 2 }).expect(200);
    expect((await reader(issued.token)).body.expiresAt).toBe(issued.expiresAt);
    const renewal = (await act('issue')).body;
    expect((await reader(renewal.token)).body.remainingMs).toBeLessThanOrEqual(120000);
    await reader(issued.token).expect(404);
    await reader(renewal.token).expect(200);
    for (const [version, action] of ['arrive', 'start'].entries())
      await post(d.client, 'orders/' + id + '/actions', { version, action }).expect(200);
    const started = (
      await db.pool.query(
        "select happened_at from order_events where order_id=$1 and command->>'action'='start'",
        [id],
      )
    ).rows[0];
    expect((await reader(renewal.token)).body.data.startedAt).toBe(started.happened_at.toISOString());
    await db.pool.query(
      "CREATE OR REPLACE FUNCTION share_now() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$ SELECT clock_timestamp()+interval '2 days' $$",
    );
    await reader(renewal.token).expect(404);
    const current = (await act('issue')).body;
    await act('revoke').expect(200);
    await act('revoke').expect(200);
    await reader(current.token).expect(404);
    expect([issued, renewal, current].some((x) => JSON.stringify(log.mock.calls).includes(x.token))).toBe(
      false,
    );
  } finally {
    log.mockRestore();
    await db.pool.query(
      'CREATE OR REPLACE FUNCTION share_now() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$ SELECT clock_timestamp() $$',
    );
  }
});
it('uses completed services, distinct reviewers and an independent identity decision in both reads', async () => {
  const d = await driver();
  const profile = async () => (await get(d.client, 'driver/rating').expect(200)).body;
  expect(await profile()).toEqual({
    rating: null,
    badges: { verified: false, experience: null, excellent: null },
  });
  const config = await policy();
  await post(a, 'admin/trust', config).expect(403);
  await post(admin, 'admin/trust', { ...config, services: 2, reviewers: 2 }).expect(200);
  await post(admin, 'admin/trust', config).expect(409);
  await verify(db.pool,d.client,admin);
  expect((await profile()).badges.verified).toBe(true);
  const c = (await register()).client;
  for (const who of [a, b, c]) {
    const id = await assign(d.client, who);
    for (const [version, action] of ['arrive', 'start', 'complete'].entries())
      await post(d.client, 'orders/' + id + '/actions', { version, action }).expect(200);
    await post(who, 'orders/' + id + '/rating', { score: 5 }).expect(200);
    if (who !== c) expect((await profile()).badges.excellent).toBeNull();
  }
  const summary = await profile();
  expect(summary).toEqual({
    rating: 5,
    badges: { verified: true, experience: 2, excellent: { minimum: 4.5, required: 3 } },
  });
  await post(admin, 'admin/finance/' + d.id + '/corrections', {
    source: 'commission',
    id: (await db.pool.query('SELECT min(order_id) AS id FROM driver_commissions WHERE driver_id=$1', [d.id]))
      .rows[0].id,
    attempt: crypto.randomUUID(),
    amount: -2000,
    reason: 'تجربة',
  }).expect(200);
  const n = await order();
  await bid(d.client, n).expect(200);
  const badges = async () => (await get(a, 'orders/' + n + '/offers')).body[0].badges;
  expect(await badges()).toEqual(summary.badges);
  await post(admin, 'admin/trust', {
    ...(await policy()),
    services: 4,
    reviewers: 5,
    identity: false,
  }).expect(200);
  expect(await badges()).toEqual({ verified: false, experience: null, excellent: null });
  expect(await badges()).toEqual((await profile()).badges);
});

it('only projects service status for parcels and purchases, stops at cancellation, and permits revocation after completion', async () => {
  const d = await driver();
  const issue = async (base: { kind: string; [key: string]: unknown }) => {
    const id = await order(a, { destination: pickup }, { ...common, ...base });
    const offer = (await bid(d.client, id).expect(200)).body;
    await choose(a, id, offer).expect(200);
    const path = 'orders/' + id + '/share';
    const token = (await post(a, path, { action: 'issue' }).expect(200)).body.token;
    const { data } = (await reader(token).expect(200)).body;
    expect(data).toEqual({
      kind: base.kind,
      phase: 'assigned',
      destination: 'المعادي',
      vehicle: 'سيارة',
      driver: 'سائق',
      startedAt: null,
    });
    return { id, path, token };
  };
  const shop = await issue({
    kind: 'shopping',
    products: [{ name: 'خاص', quantity: 2 }],
    budgetPiasters: 20000,
    shop: 'متجر سري',
    funding: 'driver',
    alternatives: 'ask',
  });
  await post(a, 'orders/' + shop.id + '/actions', { action: 'cancel', version: 0, reason: 'اختبار' }).expect(
    200,
  );
  await reader(shop.token).expect(404);
  await post(a, shop.path, { action: 'issue' }).expect(409);
  const parcel = await issue({
    kind: 'parcel',
    parcelDescription: 'خاص',
    recipientName: 'مستلم',
    recipientPhone: '01033333333',
    payer: 'recipient',
  });
  for (const [version, action] of ['arrive','pickup', 'complete'].entries())
    await post(d.client, 'orders/' + parcel.id + '/actions', { version, action }).expect(200);
  expect((await reader(parcel.token).expect(200)).body.data).toMatchObject({
    phase: 'completed',
    startedAt: null,
  });
  await post(a, parcel.path, { action: 'issue' }).expect(409);
  await post(a, parcel.path, { action: 'revoke' }).expect(200);
  await reader(parcel.token).expect(404);
});
