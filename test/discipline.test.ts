import { it, expect } from 'vitest';
import {
  a,
  b,
  admin,
  db,
  post,
  get,
  driver,
  review,
  register,
  bid,
  order,
  choose,
  pickup,
  ride,
  common,
  type Agent,
} from './offer-fixture.js';
import { race } from './lock-race.js';
const uuid = () => crypto.randomUUID();
const getRules = async () => (await get(admin, 'admin/discipline').expect(200)).body;
async function configure(extra = {}) {
  const body = {
    ...(await getRules()),
    reason: 'سياسة بيئة الاختبار',
    warningAt: 2,
    stopAt: 3,
    stopHours: 2,
    appealHours: 24,
    ...extra,
  };
  return (await post(admin, 'admin/discipline', body).expect(200)).body;
}
const market = async (p: Agent) => (await get(p, 'driver/market').expect(200)).body;
const rows = async (p: Agent) => (await get(p, 'violations').expect(200)).body;
const base = (policyVersion: number, extra = {}) => ({
  policyVersion,
  attempt: uuid(),
  category: 'conduct',
  scope: 'driver',
  outcome: 'proven',
  reason: 'سبب معلن',
  evidence: 'مرجع داخلي فقط',
  ...extra,
});
const save = (input: object) => post(admin, 'admin/violations', input);
const issue = async (target: string, extra = {}) =>
  (await save(base((await getRules()).version, { target, externalRef: uuid(), ...extra })).expect(200)).body
    .id as number;
const appeal = (p: Agent, id: number, reason = 'سبب الاعتراض') =>
  post(p, 'violations/' + id + '/appeal', { reason });
const verdict = (id: number, outcome = 'lift') =>
  post(admin, 'admin/violations/' + id + '/review', { outcome, reason: 'نتيجة المراجعة' });
const action = (p: Agent, id: number, version: number, kind: string, extra = {}) =>
  post(p, 'tickets/' + id + '/actions', { attempt: uuid(), kind, body: 'رد مسبب', version, ...extra });
const assign = async (p: Agent, body: object = ride) => {
  const id = await order(a, { destination: pickup }, body);
  const q = (await bid(p, id).expect(200)).body;
  await choose(a, id, q).expect(200);
  return id;
};
const file = async (orderId: number) =>
  (
    await post(a, 'tickets', {
      orderId,
      attempt: uuid(),
      reason: 'conduct',
      details: 'تفاصيل لا تعرض للآخرين',
    }).expect(200)
  ).body.id;
async function setTime(hours: number) {
  await db.pool.query(
    `CREATE OR REPLACE FUNCTION discipline_now() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$ SELECT '2027-01-01T00:00:00Z'::timestamptz + interval '${hours} hours' $$`,
  );
}
it('freezes thresholds and both deadlines, recomputing overlapping eligibility at the exact database instant', async () => {
  await setTime(0);
  const d = await driver(),
    p = await configure();
  await issue(d.id);
  await issue(d.id);
  const id = await issue(d.id);
  expect((await rows(d.client)).map((x: any) => x.sanction)).toEqual(['temporary', 'warning', 'notice']);
  expect((await market(d.client)).penaltyBlocked).toBe(true);
  await setTime(1);
  await configure({ stopHours: 4, appealHours: 3 });
  await post(admin, 'admin/discipline', p).expect(409);
  const second = await issue(d.id);
  const r = await rows(d.client);
  expect(r[1]).toMatchObject({
    id,
    endsAt: '2027-01-01T02:00:00.000Z',
    appealUntil: '2027-01-02T00:00:00.000Z',
  });
  await setTime(2);
  expect((await rows(d.client)).filter((x: any) => x.active).map((x: any) => x.id)).toEqual([second]);
  expect((await market(d.client)).blocked).toBe(true);
  await setTime(4);
  await appeal(d.client, second).expect(409);
  await setTime(5);
  expect((await market(d.client)).blocked).toBe(false);
  expect(
    (await db.pool.query('SELECT count(*)::int AS n FROM violations WHERE target=$1', [d.id])).rows[0].n,
  ).toBe(4);
  await setTime(24 * 91);
  await issue(d.id);
  expect((await rows(d.client))[0].occurrence).toBe(1);
});
it('serializes the same incident and different repeats, preserves independent blocks and account review', async () => {
  const d = await driver(),
    p = await configure({ warningAt: 1, stopAt: 2 });
  const incident = base(p.version, { target: d.id, externalRef: 'REF-123' });
  const both = await race(db.pool, 'accounts', d.id, [
    save(incident),
    save({ ...incident, attempt: uuid() }),
  ]);
  expect(both.map((x) => x.status).sort()).toEqual([200, 409]);
  if (both[0].status === 200) expect((await save(incident).expect(200)).body.id).toBe(both[0].body.id);
  const pair = await race(
    db.pool,
    'accounts',
    d.id,
    ['REF-124', 'REF-125'].map((externalRef) => save({ ...incident, externalRef, attempt: uuid() })),
  );
  expect(pair.map((r) => r.status)).toEqual([200, 200]);
  const list = await rows(d.client);
  expect(list.map((x: any) => x.occurrence)).toEqual([3, 2, 1]);
  expect(JSON.stringify(list)).not.toMatch(/مرجع داخلي|evidence|target|actor/);
  const [first, second] = list;
  await appeal(a, first.id).expect(404);
  await appeal(d.client, first.id).expect(200);
  await appeal(d.client, first.id).expect(200);
  await appeal(d.client, first.id, 'اعتراض مكرر').expect(409);
  await verdict(first.id).expect(200);
  await verdict(first.id).expect(200);
  expect((await market(d.client)).blocked).toBe(true);
  await appeal(d.client, second.id).expect(200);
  await review(d.id, 2, 'suspended');
  await verdict(second.id, 'warn').expect(200);
  await get(d.client, 'driver/market').expect(403);
  await order(d.client);
  expect(
    (await db.pool.query('SELECT driver_status FROM accounts WHERE id=$1', [d.id])).rows[0].driver_status,
  ).toBe('suspended');
  expect((await db.pool.query('SELECT FROM active_blocks WHERE target=$1', [d.id])).rowCount).toBe(0);
  expect((await db.pool.query('SELECT FROM notifications WHERE violation_id=$1', [first.id])).rowCount).toBe(
    2,
  );
  expect((await rows(d.client))[1].review).toBe('warn');
  await expect(db.pool.query('UPDATE violations SET reason=$1 WHERE id=$2', ['x', first.id])).rejects.toThrow(
    'Append-only',
  );
});
it('requires explicit serious findings and blocks new offers, direct dispatch and stale confirmation but preserves current commitments', async () => {
  const d = await driver();
  await configure();
  const current = await assign(d.client);
  const act = (version: number, action: string) =>
    post(d.client, 'orders/' + current + '/actions', { version, action });
  await act(0, 'arrive').expect(200);
  await act(1, 'start').expect(200);
  const v = await issue(d.id, { category: 'safety', permanent: true });
  await act(2, 'complete').expect(200);
  await post(a, 'orders/' + current + '/favorite', { saved: true }).expect(200);
  await post(a, 'orders', { ...ride, destination: pickup, favoriteId: d.id })
    .set('Idempotency-Key', uuid())
    .expect(409);
  await setTime(24 * 800);
  expect((await market(d.client)).blocked).toBe(true);
  await appeal(d.client, v).expect(409);
  await order(d.client);
  const d2 = await driver(),
    id = await order(a, { destination: pickup });
  const q = (await bid(d2.client, id).expect(200)).body;
  await issue(d2.id, { category: 'safety', permanent: true });
  expect((await market(d2.client)).jobs).toEqual([]);
  await bid(d2.client, id).expect(409);
  expect((await get(a, 'orders/' + id + '/offers')).body).toEqual([]);
  expect((await choose(a, id, q).expect(409)).body.error).toBe('ineligible');
  await save(base((await getRules()).version, { target: d.id, externalRef: 'ref', permanent: true })).expect(
    400,
  );
  const u = await register();
  const key = uuid(),
    send = () => post(u.client, 'orders', ride).set('Idempotency-Key', key);
  const previous = await send().expect(200);
  await issue(u.id, { scope: 'orders', category: 'safety', permanent: true });
  expect((await send().expect(200)).body.id).toBe(previous.body.id);
  expect((await post(u.client, 'orders', ride).set('Idempotency-Key', uuid()).expect(409)).body.error).toBe(
    'orderingBlocked',
  );
  await get(u.client, 'orders/' + previous.body.id).expect(200);
});
it('ties independent complaints appeals to one decision, never grants access to unrelated evidence and requires proof', async () => {
  const d = await driver(),
    p = await configure(),
    id = await assign(d.client),
    ticket = await file(id);
  expect((await market(d.client)).penaltyBlocked).toBe(false);
  const decision = (
    await action(admin, ticket, 0, 'decide', { plan: { kind: 'none' }, note: 'خاص بالفريق' }).expect(200)
  ).body.id;
  const before = (await get(a, 'tickets/' + ticket)).body.appealUntil;
  await configure({ appealHours: 1 });
  expect((await get(d.client, 'tickets/' + ticket)).body.appealUntil).toBe(before);
  const results = await race(db.pool, 'tickets', ticket, [
    action(a, ticket, 1, 'appeal'),
    action(d.client, ticket, 1, 'appeal', { body: 'نص خاص بالسائق' }),
  ]);
  expect(results.map((x) => x.status)).toEqual([200, 200]);
  await action(a, ticket, 3, 'appeal').expect(409);
  expect(
    (await db.pool.query('SELECT DISTINCT actor FROM ticket_appeals WHERE decision_id=$1', [decision]))
      .rowCount,
  ).toBe(2);
  expect(JSON.stringify((await get(a, 'tickets/' + ticket)).body)).not.toMatch(/نص خاص بالسائق|خاص بالفريق/);
  await get(
    admin,
    'admin/tickets/' + ticket + '/orders/' + (id + 1) + '/messages?purpose=review_appeal&version=3',
  ).expect(404);
  await get(d.client, 'admin/violations').expect(403);
  const final = (await action(admin, ticket, 3, 'final', { plan: { kind: 'none' } }).expect(200)).body.id;
  const command = base((await getRules()).version, {
    orderId: id,
    ticketId: ticket,
    decisionId: final,
    outcome: 'unproven',
  });
  const finding = (await save(command).expect(200)).body.id;
  expect((await get(admin, 'tickets/' + ticket)).body.history.at(-1).violationId).toBe(finding);
  expect((await get(a, 'tickets/' + ticket)).body.history.at(-1).violationId).toBeNull();
  await save({ ...command, attempt: uuid(), category: 'delay' }).expect(409);
  await save({
    ...command,
    attempt: uuid(),
    ticketId: undefined,
    decisionId: undefined,
    category: 'delay',
    outcome: 'excused',
  }).expect(200);
  expect((await rows(d.client)).map((x: any) => x.sanction)).toEqual(['none', 'none']);
  expect((await market(d.client)).penaltyBlocked).toBe(false);
  expect(await rows(b)).toEqual([]);
  await get(
    admin,
    'admin/tickets/' + ticket + '/orders/' + id + '/record?purpose=review_appeal&version=3',
  ).expect(404);
});
it('keeps custody visible until a separate safety clearance even after a successful appeal', async () => {
  const d = await driver(),
    p = await configure();
  const id = await assign(d.client, {
    ...common,
    kind: 'parcel',
    parcelDescription: 'ملابس',
    recipientName: 'مستلم',
    recipientPhone: '01000000123',
    payer: 'sender',
  });
  const act = (version: number, action: string) =>
    post(d.client, 'orders/' + id + '/actions', { version, action });
  await act(0, 'arrive').expect(200);
  await act(1, 'pickup').expect(200);
  const saved = (
    await save(base(p.version, { orderId: id, category: 'safety', permanent: true, pause: true })).expect(200)
  ).body.id;
  await act(2, 'complete').expect(409);
  expect((await get(a, 'orders/' + id)).body.execution).toMatchObject({
    safetyHold: true,
    custody: 'driver',
    releasedAt: null,
  });
  await appeal(d.client, saved).expect(200);
  await verdict(saved).expect(200);
  await act(2, 'complete').expect(409);
  await post(admin, 'admin/violations/' + saved + '/clear', { reason: 'توثيق المتابعة' }).expect(200);
  await act(2, 'complete').expect(200);
  expect((await get(a, 'orders/' + id)).body.execution.safetyHold).toBe(false);
});

it('retains the other party’s right after an early review and prevents a stale second financial effect', async () => {
  const d = await driver(),
    id = await assign(d.client);
  const act = (version: number, action: string) =>
    post(d.client, 'orders/' + id + '/actions', { version, action });
  await act(0, 'arrive').expect(200);
  await act(1, 'start').expect(200);
  await act(2, 'complete').expect(200);
  const t = await file(id),
    plan = { kind: 'reduce', amount: 250 };
  await action(admin, t, 0, 'decide', { plan }).expect(200);
  await action(a, t, 1, 'appeal').expect(200);
  const early = (await action(admin, t, 2, 'final', { plan }).expect(200)).body.id;
  const apply = (decisionId: number) => post(admin, 'admin/tickets/' + t + '/apply', { decisionId });
  await apply(early).expect(409);
  expect((await get(d.client, 'tickets/' + t)).body.canAppeal).toBe(true);
  await action(d.client, t, 1, 'appeal').expect(200);
  const final = (await action(admin, t, 4, 'final', { plan }).expect(200)).body.id;
  await apply(early).expect(409);
  await apply(final).expect(200);
  await apply(final).expect(200);
  expect(
    (await db.pool.query('SELECT amount_piasters FROM finance_corrections WHERE commission_id=$1', [id]))
      .rows,
  ).toEqual([{ amount_piasters: -250 }]);
});
it('serializes two incident decisions on one order and retries a lost acknowledgment without a second notice', async () => {
  const d = await driver(),
    orderId = await assign(d.client),
    p = await getRules(),
    input = base(p.version, { orderId });
  const pair = await race(db.pool, 'orders', orderId, [
    save(input),
    save({ ...input, attempt: uuid(), outcome: 'excused' }),
  ]);
  expect(pair.map((x) => x.status).sort()).toEqual([200, 409]);
  const next = base(p.version, { orderId, category: 'delay' });
  const saved = await save(next).expect(200);
  expect((await save(next).expect(200)).body.id).toBe(saved.body.id);
  await save({ ...next, reason: 'تغيير غير مسموح' }).expect(409);
  expect(
    (await db.pool.query("SELECT FROM notifications WHERE order_id=$1 AND event='violation'", [orderId]))
      .rowCount,
  ).toBe(2);
});
