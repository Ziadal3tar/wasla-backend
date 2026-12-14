import { it, expect } from 'vitest';
import { race } from './lock-race.js';
import {
  type Agent,
  db,
  admin,
  a,
  b,
  post,
  get,
  register,
  review,
  online,
  driver,
  pickup,
  destination,
  ride,
  order,
  bid,
  choose,
  contains,
  rows,
} from './offer-fixture.js';

const vote = (who: Agent, id: number, score: number) => post(who, 'orders/' + id + '/rating', { score });
const save = (who: Agent, id: number) => post(who, 'orders/' + id + '/favorite', { saved: true });
const release = (id: number, owner = a) => post(owner, 'orders/' + id + '/publish', {});
const decline = (who: Agent, id: number) => post(who, 'driver/orders/' + id + '/decline', {});
const respond = (who: Agent, id: number) => bid(who, id, { scope: 'exclusive' });
const list = async (who: Agent) => (await get(who, 'favorites').expect(200)).body;
const profile = async (who: Agent) => (await get(who, 'driver/rating').expect(200)).body;
const create = (favoriteId: string, changes = {}, owner = a, key = crypto.randomUUID()) =>
  post(owner, 'orders', { ...ride, destination: pickup, favoriteId, ...changes }).set('Idempotency-Key', key);
const offers = async (id: number) => (await get(a, 'orders/' + id + '/offers').expect(200)).body;
const directState = async (id: number) => (await get(a, 'orders/' + id).expect(200)).body.invitation.state;
const committed = async (id: number) =>
  (
    await db.pool.query(
      `SELECT status,direct_state,(SELECT count(*)::int FROM offers WHERE order_id=$1 AND status='active') AS active FROM orders WHERE id=$1`,
      [id],
    )
  ).rows;
const expire = (id: number) =>
  db.pool.query("UPDATE orders SET reply_until=clock_timestamp()-interval '1 second' WHERE id=$1", [id]);
async function finish(d: Agent, customer = a) {
  const id = await order(customer, { destination: pickup });
  const q = (await bid(d, id).expect(200)).body;
  await choose(customer, id, q).expect(200);
  for (const [version, action] of ['arrive', 'start', 'complete'].entries())
    await post(d, 'orders/' + id + '/actions', { version, action }).expect(200);
  return id;
}
async function favorite() {
  const d = await driver(['ride']);
  const original = await finish(d.client);
  await save(a, original).expect(200);
  return { ...d, original };
}

it('limits feedback to completed participants, serializes retries and keeps audit data private', async () => {
  const d = await driver(),
    id = await order(a, { destination: pickup });
  await vote(a, id, 5).expect(409);
  const q = (await bid(d.client, id).expect(200)).body;
  await choose(a, id, q).expect(200);
  await save(a, id).expect(409);
  await vote(d.client, id, 4).expect(409);
  for (const [version, action] of ['arrive', 'start', 'complete'].entries())
    await post(d.client, 'orders/' + id + '/actions', { version, action }).expect(200);
  await vote(b, id, 4).expect(404);
  await vote(a, id, 0).expect(400);
  await vote(a, id, 6).expect(400);
  await post(a, 'orders/' + id + '/rating', { score: 4, targetId: d.id }).expect(400);
  expect(await profile(d.client)).toEqual({ rating: null, badges:{experience:null,verified:false,excellent:null} });
  const responses = await race(db.pool, 'orders', id, [vote(a, id, 5), vote(a, id, 5)]);
  expect(responses.map((r) => r.status)).toEqual([200, 200]);
  await vote(a, id, 5).expect(200);
  await vote(a, id, 4).expect(409);
  expect((await get(d.client, 'orders/' + id + '/feedback')).body).toEqual({ score: null, saved: false });
  await vote(d.client, id, 3).expect(200);
  await save(d.client, id).expect(403);
  const votes = await db.pool.query(
    'SELECT target_role,score FROM ratings WHERE order_id=$1 ORDER BY target_role',
    [id],
  );
  expect(votes.rows).toEqual([
    { target_role: 'customer', score: 3 },
    { target_role: 'driver', score: 5 },
  ]);
  expect(await profile(d.client)).toEqual({ rating: 'limited', badges:{experience:null,verified:false,excellent:null} });
  await get(a, 'admin/orders/' + id + '/ratings').expect(403);
  expect((await get(admin, 'admin/orders/' + id + '/ratings').expect(200)).body).toContainEqual(
    expect.objectContaining({ raterId: d.id, targetRole: 'customer', score: 3 }),
  );
});
it('uses distinct reviewers and the real mean across profile, favorite and offer without public metadata', async () => {
  const d = await favorite();
  await vote(a, d.original, 5).expect(200);
  await vote(a, await finish(d.client), 4).expect(200);
  const adjust = () =>
    post(admin, 'admin/finance/' + d.id + '/corrections', {
      source: 'commission',
      id: d.original,
      attempt: crypto.randomUUID(),
      amount: -2000,
      reason: 'تصحيح اختبار',
    });
  await adjust().expect(200);
  await vote(b, await finish(d.client, b), 3).expect(200);
  expect(await profile(d.client)).toEqual({ rating: 'limited', badges:{experience:null,verified:false,excellent:null} });
  const c = (await register()).client;
  await vote(c, await finish(d.client, c), 2).expect(200);
  await adjust().expect(200);
  expect(await profile(d.client)).toEqual({ rating: 3.5, badges:{experience:null,verified:false,excellent:null} });
  expect(await list(a)).toContainEqual({ driverId: d.id, name: 'سائق', rating: 3.5 });
  const id = await order();
  const q = (await bid(d.client, id).expect(200)).body;
  expect(await offers(id)).toEqual([{ ...q, badges:{experience:null,verified:false,excellent:null}, driver: 'سائق', rating: 3.5, serverTime: expect.any(String) }]);
});
it('isolates saved drivers across accounts and persists them through logout even when offline', async () => {
  const d = await driver(),
    owner = await register(),
    c = owner.client;
  const id = await finish(d.client, c);
  await save(b, id).expect(404);
  await save(c, id).expect(200);
  await save(c, id).expect(200);
  await post(c, 'logout', {}).expect(200);
  await get(c, 'favorites').expect(401);
  await post(c, 'auth/login', owner.credentials).expect(200);
  await online(d.client, false);
  await post(b, 'favorites/remove', { driverId: d.id }).expect(200);
  expect(await list(b)).toEqual([]);
  expect(await list(c)).toEqual([{ driverId: d.id, name: 'سائق', rating: null }]);
  await create(d.id, {}, c).expect(409);
  await online(d.client);
  await create(d.id, {}, b).expect(409);
  await post(c, 'favorites/remove', { driverId: d.id }).expect(200);
  expect(await list(c)).toEqual([]);
  await create(d.id, {}, c).expect(409);
});
it('keeps invitations private, rejects foreign access and prevents stale replies after explicit release', async () => {
  const d = await favorite(),
    other = await driver();
  const key = crypto.randomUUID(),
    { id } = (await create(d.id, {}, a, key).expect(200)).body;
  expect((await create(d.id, {}, a, key).expect(200)).body.id).toBe(id);
  await create(other.id, {}, a, key).expect(409);
  const job = await contains(d.client, id);
  expect(job).toEqual({
    orderId: id,
    kind: 'ride',
    origin: 'المعادي',
    destination: 'المعادي',
    payment: 'cash',
    scheduledAt: null,
    pricePiasters: 10050,
    passengers: 2,
    luggage: true,
    replyUntil: expect.any(String),
  });
  expect(await contains(other.client, id)).toBeUndefined();
  await get(d.client, 'driver/orders/' + id).expect(404);
  await bid(other.client, id).expect(404);
  await respond(other.client, id).expect(404);
  await decline(other.client, id).expect(404);
  await release(id, b).expect(404);
  await release(id).expect(409);
  await decline(d.client, id).expect(200);
  expect(await directState(id)).toBe('declined');
  expect(await contains(other.client, id)).toBeUndefined();
  await respond(d.client, id).expect(409);
  const pair = await race(db.pool, 'orders', id, [release(id), release(id)]);
  expect(pair.map((r) => r.body.id)).toEqual([id, id]);
  const shown = await contains(other.client, id);
  expect(shown.orderId).toBe(id);
  expect(shown.replyUntil).toBeUndefined();
  await respond(d.client, id).expect(409);
  await decline(d.client, id).expect(409);
  const q = (await bid(other.client, id).expect(200)).body;
  await choose(a, id, q).expect(200);
  await release(id).expect(200);
  const assigned = (await get(other.client, 'driver/orders/' + id).expect(200)).body;
  expect(assigned.invitation).toBeUndefined();
  expect(assigned.request.favoriteId).toBeUndefined();
});
it('serializes reply and publish on independent connections before and across the deadline', async () => {
  const d = await favorite();
  const id = (await create(d.id).expect(200)).body.id;
  const pair = await race(db.pool, 'orders', id, [respond(d.client, id), release(id)]);
  expect(pair.map((r) => r.status)).toEqual([200, 409]);
  await expire(id);
  expect(await directState(id)).toBe('offered');
  await release(id).expect(409);
  expect(await committed(id)).toEqual([{ status: 'awaiting_offers', direct_state: 'offered', active: 1 }]);
  const late = (await create(d.id).expect(200)).body.id;
  await db.pool.query(
    "UPDATE orders SET reply_until=clock_timestamp()+interval '300 milliseconds' WHERE id=$1",
    [late],
  );
  const raced = await race(db.pool, 'orders', late, [respond(d.client, late), release(late)], 450);
  expect(raced.map((r) => r.status)).toEqual([409, 200]);
  expect(await committed(late)).toEqual([
    { status: 'awaiting_offers', direct_state: 'published', active: 0 },
  ]);
  await choose(a, id, pair[0].body).expect(200);
  expect(await committed(id)).toEqual([{ status: 'assigned', direct_state: 'offered', active: 0 }]);
});
it('allows publication on quote expiry even before reply deadline and never selects a stale quote', async () => {
  const d = await favorite(),
    id = (await create(d.id).expect(200)).body.id;
  const q = (await respond(d.client, id).expect(200)).body;
  await db.pool.query(
    "UPDATE offers SET issued_at=now()-interval '2 minutes',expires_at=now()-interval '1 minute' WHERE order_id=$1",
    [id],
  );
  expect(await directState(id)).toBe('offerExpired');
  await release(id).expect(200);
  await choose(a, id, q).expect(409);
  expect(await committed(id)).toEqual([{ status: 'awaiting_offers', direct_state: 'published', active: 0 }]);
});
it('blocks debt at the exact limit on creation, reply and confirmation without leaking finances', async () => {
  const d = await favorite();
  const id = (await create(d.id).expect(200)).body.id;
  const other = (await create(d.id).expect(200)).body.id;
  const q = (await respond(d.client, id).expect(200)).body;
  await post(admin, 'admin/finance/' + d.id + '/corrections', {
    source: 'commission',
    id: d.original,
    amount: 4000,
    attempt: crypto.randomUUID(),
    reason: 'اختبار حد المديونية',
  }).expect(200);
  expect((await get(d.client, 'driver/market')).body).toMatchObject({
    debt: 6000,
    limit: 6000,
    blocked: true,
    jobs: [],
  });
  expect((await create(d.id).expect(409)).body).toEqual({ error: 'ineligible' });
  expect((await post(a, 'favorites/check', { ...ride, favoriteId: d.id }).expect(409)).body).toEqual({
    error: 'ineligible',
  });
  await respond(d.client, other).expect(409);
  expect(await offers(id)).toEqual([]);
  expect((await choose(a, id, q).expect(409)).body).toEqual({ error: 'ineligible' });
  expect((await rows([id]))[0].driver_id).toBeNull();
});
it('enforces payment, service, village, conflicting commitments and later driver suspension', async () => {
  const d = await favorite();
  await create(d.id, { payment: 'wallet' }).expect(409);
  await create(d.id, { pickup: destination }).expect(409);
  await create(d.id, {
    kind: 'parcel',
    passengers: undefined,
    luggage: undefined,
    parcelDescription: 'كتب',
    recipientName: 'مستلم',
    recipientPhone: '01122233344',
    payer: 'sender',
  }).expect(409);
  const scheduledAt = '2090-05-01T10:00',
    pending = (await create(d.id, { scheduledAt }).expect(200)).body.id;
  const q = (await respond(d.client, pending).expect(200)).body;
  const booking = await order(b, { scheduledAt });
  await choose(b, booking, (await bid(d.client, booking).expect(200)).body).expect(200);
  await create(d.id, { scheduledAt }).expect(409);
  expect((await choose(a, pending, q).expect(409)).body).toEqual({ error: 'ineligible' });
  const id = (await create(d.id).expect(200)).body.id;
  const current = (await respond(d.client, id).expect(200)).body;
  await review(d.id, 2, 'suspended');
  expect((await choose(a, id, current).expect(409)).body).toEqual({ error: 'ineligible' });
  expect((await create(d.id).expect(409)).body).toEqual({ error: 'ineligible' });
  expect(await list(a)).toContainEqual({ driverId: d.id, name: 'سائق', rating: null });
});

it('freezes reply time at creation, uses the configured quote life at reply, and never changes old attempts', async () => {
  const d = await favorite();
  const original = (await get(admin, 'coverage')).body;
  const policy = (version: number, data: object) =>
    post(admin, 'admin/coverage', { kind: 'policy', version, data, reason: 'ضبط فترات الاختبار' }).expect(
      200,
    );
  const updated = await policy(original.version, { ...original.policy, directMinutes: 4, offerMinutes: 9 });
  try {
    const key = crypto.randomUUID();
    const first = (await create(d.id, {}, a, key).expect(200)).body;
    const quote = (await respond(d.client, first.id).expect(200)).body;
    const sql = await db.pool.query(
      `SELECT round(extract(epoch FROM (o.reply_until-o.created_at)))::int AS reply,
 extract(epoch FROM (q.expires_at-q.issued_at))::int AS lifetime
 FROM orders o JOIN offers q ON q.order_id=o.id WHERE o.id=$1`,
      [first.id],
    );
    expect(sql.rows).toEqual([{ reply: 240, lifetime: 540 }]);
    await post(a, 'favorites/remove', { driverId: d.id }).expect(200);
    await online(d.client, false);
    const replay = (await create(d.id, {}, a, key).expect(200)).body;
    expect(replay.invitation).toMatchObject({
      state: 'offered',
      replyUntil: first.invitation.replyUntil,
      offerUntil: quote.expiresAt,
    });
    expect(replay.id).toBe(first.id);
  } finally {
    await policy(updated.body.version, original.policy);
  }
});

it('cancels timed-out direct request without allowing stale publication', async () => {
  const d = await favorite();
  const { id } = (await create(d.id).expect(200)).body;
  await expire(id);
  expect(await directState(id)).toBe('timeout');
  const result = await post(a, 'orders/' + id + '/cancel-pending', {}).expect(200);
  expect(result.body.invitation).toBeUndefined();
  await release(id).expect(409);
  await respond(d.client, id).expect(409);
  expect(await committed(id)).toEqual([{ status: 'cancelled', direct_state: 'waiting', active: 0 }]);
});

it('sends exclusive, refusal, timeout and expiry once using the currently applicable deadline', async () => {
  const d = await favorite();
  const { processDue } = await import('../src/deadlines.js');
  const events = async (id: number) =>
    (await db.pool.query('SELECT event FROM notifications WHERE order_id=$1 ORDER BY id', [id])).rows.map(
      (r) => r.event,
    );
  const due = async (id: number) =>
    (await db.pool.query('SELECT notice_due_at t FROM orders WHERE id=$1', [id])).rows[0].t;
  const key = crypto.randomUUID();
  const first = (await create(d.id, {}, a, key).expect(200)).body.id;
  await create(d.id, {}, a, key).expect(200);
  await decline(d.client, first).expect(200);
  await decline(d.client, first).expect(200);
  expect(await events(first)).toEqual(['invitation', 'declined']);
  const second = (await create(d.id).expect(200)).body.id;
  const deadline = await due(second);
  await processDue(new Date(+deadline + 5));
  await processDue(new Date(+deadline + 5));
  expect(await events(second)).toEqual(['invitation', 'replyExpired']);
  const third = (await create(d.id).expect(200)).body.id;
  const q = (await respond(d.client, third).expect(200)).body;
  expect(+(await due(third))).toBe(Date.parse(q.expiresAt));
  await processDue(new Date(Date.parse(q.expiresAt) - 1));
  expect(await events(third)).toEqual(['invitation', 'offer']);
  await processDue(new Date(q.expiresAt));
  await processDue(new Date(+deadline + 50000));
  expect(await events(third)).toEqual(['invitation', 'offer', 'offerExpired']);
  const fourth = (await create(d.id).expect(200)).body.id;
  await post(a, 'orders/' + fourth + '/cancel-pending', {}).expect(200);
  await processDue(new Date(+deadline + 50000));
  expect(await events(fourth)).toEqual(['invitation', 'cancelled']);
  expect((await get(d.client, 'driver/market')).body.cancelledInvitations).toContain(fourth);
});
