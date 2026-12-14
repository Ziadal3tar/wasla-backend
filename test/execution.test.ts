import { beforeAll, afterAll, it, expect } from 'vitest';
import request from 'supertest';
import { sandbox } from './sandbox.js';
import { race } from './lock-race.js';
type Agent = ReturnType<typeof request.agent>;
let db: Awaited<ReturnType<typeof sandbox>>, owner: Agent, admin: Agent;
const post = (p: Agent, path: string, data: object) =>
  p
    .post('/api/' + path)
    .set('Origin', process.env.ORIGIN!)
    .send(data);
let n = 0;
async function register() {
  const client = request.agent(db.app);
  const { body } = await post(client, 'auth/register', {
    phone: '010' + String(++n).padStart(8, '0'),
    password: crypto.randomUUID(),
  }).expect(200);
  return { client, id: body.id as string };
}
async function driver() {
  const { id, client } = await register();
  await post(client, 'driver/apply', {
    name: 'سائق',
    vehicle: 'سيارة',
    village: 'المعادي',
    payments: ['cash'],
    services: ['ride', 'parcel', 'shopping'],
    document: true,
  }).expect(200);
  await post(admin, 'admin/decision', {
    id,
    version: 1,
    kind: 'driver',
    status: 'approved',
    reason: 'مراجعة',
  }).expect(200);
  await post(client, 'driver/availability', { available: true }).expect(200);
  return client;
}
beforeAll(async () => {
  db = await sandbox();
  admin = request.agent(db.app);
  await post(admin, 'auth/login', db.admin).expect(200);
  owner = (await register()).client;
});
afterAll(async () => {
  await db?.close();
});
const pickup = { village: 'المعادي', villageId: '10000000-0000-4000-8000-000000000003', landmark: 'محطة' };
const destination = {
  village: 'الدقي',
  villageId: '10000000-0000-4000-8000-000000000004',
  landmark: 'مدرسة',
};
const details = {
  ride: { passengers: 1, luggage: '' },
  parcel: {
    recipientName: 'مستلم',
    recipientPhone: '01111000000',
    parcelDescription: 'ملابس',
    payer: 'sender',
  },
  shopping: {
    products: [
      { name: 'لبن', quantity: 2 },
      { name: 'خبز', quantity: 3 },
    ],
    budgetPiasters: 20000,
    alternatives: 'ask',
    funding: 'driver',
    shop: '',
  },
};
async function assign(d: Agent, kind: keyof typeof details = 'ride', scheduledAt: string | null = null) {
  const body = {
    kind,
    ...details[kind],
    pickup,
    destination,
    payment: 'cash',
    pricePiasters: 12345,
    other: null,
    scheduledAt,
  };
  const id: number = (
    await post(owner, 'orders', body).set('Idempotency-Key', crypto.randomUUID()).expect(200)
  ).body.id;
  const q = (await post(d, 'driver/orders/' + id + '/offers', { eta: 5, pricePiasters: 10000 }).expect(200))
    .body;
  await post(owner, 'orders/' + id + '/confirm', { offerId: q.id, pricePiasters: q.pricePiasters }).expect(
    200,
  );
  return id;
}
const act = (p: Agent, id: number, version: number, action: string, data = {}) =>
  post(p, 'orders/' + id + '/actions', { version, action, ...data });
const reason = { reason: 'اختبار' };
const state = async (id: number) =>
  (
    await db.pool.query(
      `SELECT status,released_at,execution,commission_piasters,
 (SELECT count(*)::int FROM order_events WHERE order_id=o.id AND command->>'action'='complete') completions,
 (SELECT count(*)::int FROM driver_commissions WHERE order_id=o.id) accruals,
 (SELECT amount_piasters FROM driver_commissions WHERE order_id=o.id) amount
 FROM orders o WHERE id=$1`,
      [id],
    )
  ).rows[0];
const market = async (d: Agent) => (await d.get('/api/driver/market').expect(200)).body;
const backdate = async (id: number) =>
  db.pool.query(
    `UPDATE orders SET confirmed_at=confirmed_at-interval '2 hours',arrival_at=arrival_at-interval '2 hours',busy_from=busy_from-interval '2 hours' WHERE id=$1`,
    [id],
  );
it('enforces roles, ordered ride stages, idempotent completion, post-completion objection and expiring destination permit', async () => {
  const d = await driver(),
    other = await driver(),
    id = await assign(d);
  await act(other, id, 0, 'arrive').expect(404);
  await act(owner, id, 0, 'arrive').expect(403);
  await act(d, id, 0, 'start').expect(409);
  await act(d, id, 0, 'arrive').expect(200);
  await act(d, id, 1, 'pickup').expect(409);
  await act(d, id, 1, 'start').expect(200);
  await act(d, id, 2, 'complete').expect(200);
  const retry = (await act(d, id, 2, 'complete').expect(200)).body.execution;
  expect(retry.history.map((e: { command: { action: string } }) => e.command.action)).toEqual([
    'arrive',
    'start',
    'complete',
  ]);
  expect(retry.accruedPiasters).toBe(2000);
  expect(await state(id)).toMatchObject({ status: 'completed', completions: 1, accruals: 1, amount: 2000 });
  expect(await market(d)).toMatchObject({ village: 'الدقي', temporary: { orderId: id } });
  await post(d, 'driver/return-home', { village: 'مكان آخر' }).expect(400);
  await db.pool.query('UPDATE accounts SET temporary_until=now() WHERE temporary_order_id=$1', [id]);
  expect(await market(d)).toMatchObject({ village: 'المعادي', temporary: null });
  await act(owner, id, 3, 'disputeCompletion', reason).expect(200);
  await act(admin, id, 4, 'resolve', reason).expect(200);
  expect(await state(id)).toMatchObject({
    status: 'completed',
    completions: 1,
    accruals: 1,
    amount: 2000,
    execution: { followUp: 'resolved' },
  });
});
it('one terminal decision under a real admin cancel versus driver complete race', async () => {
  const d = await driver(),
    id = await assign(d);
  await act(d, id, 0, 'arrive').expect(200);
  await act(d, id, 1, 'start').expect(200);
  const result = await race(db.pool, 'orders', id, [
    act(d, id, 2, 'complete'),
    act(admin, id, 2, 'cancel', reason),
  ]);
  expect(result.map((r) => r.status).sort()).toEqual([200, 409]);
  const done = result[0].status === 200;
  const row = await state(id);
  expect(row).toMatchObject({
    status: done ? 'completed' : 'cancelled',
    accruals: +done,
    completions: +done,
    amount: done ? 2000 : null,
  });
  expect(row.released_at).toBeInstanceOf(Date);
  const events = (await db.pool.query('SELECT * FROM order_events WHERE order_id=$1 ORDER BY version', [id]))
    .rows;
  expect(events).toHaveLength(3);
  expect(events[2].phase).toBe(row.status);
  expect(events[2].happened_at).toEqual(row.released_at);
  await post(d, 'driver/return-home', {}).expect(200);
  await assign(d);
});
it('rolls back release and event on a posting failure and freezes a zero commission', async () => {
  const d = await driver();
  await db.pool.query(
    "UPDATE service_config SET policy=policy||jsonb_build_object('freeDays',1,'freeFrom',$1::bigint)",
    [Date.now() - 1000],
  );
  const id = await assign(d);
  await db.pool.query("UPDATE service_config SET policy=policy||jsonb_build_object('freeDays',0)");
  await act(d, id, 0, 'arrive').expect(200);
  await act(d, id, 1, 'start').expect(200);
  await db.pool.query(
    'ALTER TABLE driver_commissions ADD CONSTRAINT fail_post CHECK (amount_piasters<>0) NOT VALID',
  );
  try {
    await act(d, id, 2, 'complete').expect(503);
  } finally {
    await db.pool.query('ALTER TABLE driver_commissions DROP CONSTRAINT fail_post');
  }
  expect(await state(id)).toMatchObject({
    status: 'assigned',
    released_at: null,
    accruals: 0,
    completions: 0,
    execution: { version: 2 },
  });
  await act(d, id, 2, 'complete').expect(200);
  expect(await state(id)).toMatchObject({ amount: 0, accruals: 1, completions: 1 });
});
it('keeps custody on cancellation and failed delivery, releases only on documented handover with follow-up', async () => {
  const d = await driver(),
    id = await assign(d, 'parcel');
  await act(d, id, 0, 'arrive').expect(200);
  await act(d, id, 1, 'pickup').expect(200);
  await act(owner, id, 2, 'cancel', reason).expect(200);
  await act(d, id, 3, 'complete').expect(409);
  await act(admin, id, 3, 'resume', reason).expect(200);
  await act(d, id, 4, 'failed', reason).expect(200);
  expect(await state(id)).toMatchObject({
    status: 'assigned',
    released_at: null,
    execution: { custody: 'driver', phase: 'review' },
  });
  await act(admin, id, 5, 'handover', reason).expect(400);
  const evidence = { ...reason, holder: 'المرسل', reference: 'مرجع توثيق الاسترداد' };
  await act(d, id, 5, 'handover', evidence).expect(403);
  await act(admin, id, 5, 'handover', evidence).expect(200);
  expect(await state(id)).toMatchObject({
    status: 'cancelled',
    accruals: 0,
    execution: { custody: 'transferred', followUp: 'handover' },
  });
  await assign(d);
  await act(admin, id, 6, 'resolve', reason).expect(200);
});
it('invalidates approved baskets on edits and prevents overspending or silently buying rejected substitutions', async () => {
  const d = await driver(),
    id = await assign(d, 'shopping');
  await act(d, id, 0, 'arrive').expect(200);
  const update = {
    lines: [
      { name: 'جبنة', quantity: 1 },
      { name: 'خبز', quantity: 0 },
    ],
    limitPiasters: 30000,
  };
  await act(d, id, 1, 'propose', { ...update, limitPiasters: 60000 }).expect(403);
  await act(d, id, 1, 'propose', update).expect(200);
  await act(owner, id, 2, 'approve', { proposalVersion: 2 }).expect(200);
  await act(d, id, 3, 'propose', { ...update, limitPiasters: 32000 }).expect(200);
  await act(owner, id, 4, 'approve', { proposalVersion: 2 }).expect(409);
  await act(d, id, 4, 'purchase', { proposalVersion: 2, costPiasters: 11000 }).expect(409);
  await act(owner, id, 4, 'reject', { proposalVersion: 4 }).expect(200);
  await act(d, id, 5, 'purchase', { proposalVersion: null, costPiasters: 21000 }).expect(409);
  await act(d, id, 5, 'propose', update).expect(200);
  await act(owner, id, 6, 'approve', { proposalVersion: 6 }).expect(200);
  await act(d, id, 7, 'purchase', { proposalVersion: 6, costPiasters: 30001 }).expect(409);
  const s = (await act(d, id, 7, 'purchase', { proposalVersion: 6, costPiasters: 29005 }).expect(200)).body
    .execution;
  expect(s.receipt).toEqual({ lines: [update.lines[0]], proposalVersion: 6, costPiasters: 29005 });
  await act(owner, id, 8, 'cancel', reason).expect(200);
  expect(await state(id)).toMatchObject({
    status: 'assigned',
    execution: { phase: 'review', custody: 'driver' },
  });
});
it('withdraws unanswered changes back to original shopping terms and supports cancellation before custody', async () => {
  const d = await driver(),
    id = await assign(d, 'shopping');
  await act(d, id, 0, 'arrive').expect(200);
  await act(d, id, 1, 'propose', { lines: details.shopping.products, limitPiasters: 25000 }).expect(200);
  await act(d, id, 2, 'purchase', { costPiasters: 10000, proposalVersion: null }).expect(409);
  await act(d, id, 2, 'withdraw').expect(200);
  await act(d, id, 3, 'purchase', { costPiasters: 25000, proposalVersion: null }).expect(409);
  await act(owner, id, 3, 'cancel', reason).expect(200);
  expect(await state(id)).toMatchObject({ status: 'cancelled', accruals: 0 });
});
it('server deadline, disputed arrival, no penalty and future booking start guard', async () => {
  const d = await driver(),
    id = await assign(d),
    later = await assign(d, 'ride', '2090-06-11T15:00');
  await act(d, later, 0, 'arrive').expect(409);
  await act(owner, id, 0, 'cancelLate', reason).expect(409);
  await act(d, id, 0, 'arrive').expect(200);
  await act(owner, id, 1, 'disputeArrival', reason).expect(200);
  await act(d, id, 2, 'start').expect(409);
  await backdate(id);
  await act(owner, id, 2, 'cancelLate', reason).expect(200);
  expect(await state(id)).toMatchObject({
    status: 'cancelled',
    accruals: 0,
    execution: { lateCancellation: true },
  });
  expect(await state(later)).toMatchObject({ status: 'assigned', released_at: null });
  const next = await assign(d);
  await backdate(next);
  await act(owner, next, 0, 'cancelLate', reason).expect(200);
});

it('a driver cannot bypass an arrival objection by immediately starting, and a timely claim is not a late cancellation', async () => {
  const d = await driver(),
    id = await assign(d);
  await backdate(id);
  // Simulate a claim from before the grace deadline, now well past that deadline.
  await db.pool.query(
    "UPDATE orders SET execution=jsonb_build_object('version',0,'phase','arrived','arrivedAt',arrival_at) WHERE id=$1",
    [id],
  );
  await act(owner, id, 0, 'cancelLate', reason).expect(409);
  await act(d, id, 0, 'start').expect(200);
  await act(owner, id, 1, 'disputeArrival', reason).expect(200);
  await act(d, id, 2, 'complete').expect(409);
  await act(admin, id, 2, 'resolve', reason).expect(200);
  await act(d, id, 3, 'complete').expect(200);
  expect(await state(id)).toMatchObject({ status: 'completed', accruals: 1 });
});
it('a due booking cannot overlap a running ride and is still executable after that ride ends', async () => {
  const d = await driver(),
    current = await assign(d),
    future = await assign(d, 'parcel', '2090-06-11T15:00');
  await act(d, current, 0, 'arrive').expect(200);
  await act(d, current, 1, 'start').expect(200);
  await db.pool.query(
    `UPDATE orders SET confirmed_at=now()-interval '3 hours',busy_from=now()-interval '2 hours',scheduled_at=now()-interval '100 minutes',arrival_at=now()-interval '100 minutes',busy_until=now()-interval '45 minutes' WHERE id=$1`,
    [future],
  );
  await act(d, future, 0, 'arrive').expect(409);
  await act(d, current, 2, 'complete').expect(200);
  const commitment = (await market(d)).offers.find((q: { orderId: number }) => q.orderId === future);
  expect(commitment).toMatchObject({ due: true, orderStatus: 'assigned' });
  const s = (await act(d, future, 0, 'arrive').expect(200)).body.execution;
  expect(s.lateCancellationAllowed).toBe(true);
  await act(owner, future, 1, 'cancelLate', reason).expect(200);
  expect(await state(future)).toMatchObject({ status: 'cancelled', accruals: 0 });
});
