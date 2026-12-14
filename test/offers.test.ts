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
  review,
  online,
  driver,
  pickup,
  destination,
  common,
  ride,
  order,
  bid,
  choose,
  jobs,
  contains,
  rows,
} from './offer-fixture.js';
it('uses approved village, temporary expiry, services, payment and availability, never driver-supplied eligibility', async () => {
  const { client: d, id } = await driver(['ride']);
  const normal = await order(),
    reverse = await order(a, { pickup: destination, destination: pickup }),
    own = await order(d),
    wallet = await order(a, { payment: 'wallet' });
  const shopping = await order(
    a,
    {
      kind: 'shopping',
      budgetPiasters: 30000,
      products: [{ name: 'منتج خاص', quantity: 3 }],
      shop: 'سري',
      alternatives: 'ask',
      funding: 'customer',
    },
    common,
  );
  await post(d, 'driver/availability', { available: true, village: 'الدقي' }).expect(400);
  await bid(d, normal, { driverId: id, debt: 0 }).expect(400);
  for (const n of [reverse, own, wallet, shopping]) {
    expect(await contains(d, n)).toBeUndefined();
    await bid(d, n).expect(409);
  }
  expect(await contains(d, normal)).toEqual({
    orderId: normal,
    kind: 'ride',
    origin: 'المعادي',
    destination: 'الدقي',
    payment: 'cash',
    pricePiasters: 10050,
    scheduledAt: null,
    passengers: 2,
    luggage: true,
  });
  await online(d, false);
  expect(await jobs(d)).toEqual([]);
  await bid(d, normal).expect(409);
  await online(d);
  await db.pool.query(
    "UPDATE accounts SET temporary_village=$2,temporary_until=now()+interval '1 minute' WHERE id=$1",
    [id, destination.villageId],
  );
  expect(await contains(d, reverse)).toBeTruthy();
  expect(await contains(d, normal)).toBeUndefined();
  await db.pool.query('UPDATE accounts SET temporary_until=now() WHERE id=$1', [id]);
  expect(await contains(d, normal)).toBeTruthy();
  const { client: shop } = await driver();
  expect(await contains(shop, shopping)).toEqual({
    orderId: shopping,
    kind: 'shopping',
    origin: 'المعادي',
    destination: 'الدقي',
    payment: 'cash',
    pricePiasters: 10050,
    scheduledAt: null,
    funding: 'customer',
    budgetPiasters: 30000,
    items: 1,
    units: 3,
  });
  await bid(shop, shopping, { pricePiasters: 7000 }).expect(200);
  expect((await rows([shopping]))[0].status).toBe('awaiting_offers');
});
it('one order lock selects one driver, closes rivals, protects private data and replays lost responses', async () => {
  const ds = await Promise.all([driver(), driver()]);
  const id = await order(
    a,
    {
      kind: 'parcel',
      recipientName: 'مستلم',
      recipientPhone: '01244444444',
      parcelDescription: 'خاص',
      payer: 'recipient',
    },
    common,
  );
  const qs = await Promise.all(
    ds.map(async (d, i) => (await bid(d.client, id, { pricePiasters: 10050 + 100 * i }).expect(200)).body),
  );
  const publicInfo = await contains(ds[0].client, id);
  expect(Object.keys(publicInfo).sort()).toEqual([
    'destination',
    'kind',
    'orderId',
    'origin',
    'payer',
    'payment',
    'pricePiasters',
    'scheduledAt',
  ]);
  const choices = (await get(a, 'orders/' + id + '/offers').expect(200)).body;
  expect(choices).toHaveLength(2);
  expect(Object.keys(choices[0]).sort()).toEqual([
    'badges',
    'driver',
    'eta',
    'expiresAt',
    'id',
    'pricePiasters',
    'rating',
    'serverTime',
  ]);
  expect(choices[0].rating).toBeNull();
  await get(b, 'orders/' + id + '/offers').expect(404);
  await choose(b, id, qs[0]).expect(404);
  const path = 'driver/orders/' + id;
  await get(ds[0].client, path).expect(404);
  const results = await race(
    db.pool,
    'orders',
    id,
    qs.map((q) => choose(a, id, q)),
  );
  expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  const win = results.findIndex((r) => r.status === 200),
    lose = 1 - win;
  expect(results[lose].body.error).toBe('assigned');
  const [saved] = await rows([id]);
  expect(saved).toMatchObject({
    status: 'assigned',
    offer_id: qs[win].id,
    driver_id: ds[win].id,
    agreed_piasters: qs[win].pricePiasters,
  });
  expect(+saved.arrival_at - +saved.confirmed_at).toBe(600000);
  expect(+saved.busy_until - +saved.busy_from).toBe(65 * 60000);
  expect(
    (await db.pool.query('SELECT status FROM offers WHERE order_id=$1 ORDER BY status', [id])).rows,
  ).toEqual([{ status: 'closed' }, { status: 'selected' }]);
  await get(ds[lose].client, path).expect(404);
  await get(ds[lose].client, 'orders/' + id).expect(404);
  expect((await get(ds[win].client, path).expect(200)).body.request.recipientName).toBe('مستلم');
  await online(ds[win].client, false);
  expect((await choose(a, id, qs[win]).expect(200)).body).toEqual(results[win].body);
  expect((await rows([id]))[0].confirmed_at).toEqual(saved.confirmed_at);
});
it('serializes two different customers on one driver calendar and accepts disjoint future slots', async () => {
  const d = await driver();
  const future = async (client: Agent, time: string) => {
    const id = await order(client, { scheduledAt: '2090-06-12T' + time });
    return { id, request: choose(client, id, (await bid(d.client, id).expect(200)).body) };
  };
  const pair = await Promise.all([future(a, '10:00'), future(b, '10:25')]);
  const result = await race(
    db.pool,
    'accounts',
    d.id,
    pair.map((x) => x.request),
  );
  expect(result.map((r) => r.status).sort()).toEqual([200, 409]);
  const saved = await rows(pair.map((x) => x.id));
  expect(saved.filter((r) => r.driver_id === d.id)).toHaveLength(1);
  expect(saved.find((r) => !r.driver_id).busy_from).toBeNull();
  const later = await Promise.all([future(a, '12:00'), future(b, '14:00')]);
  const both = await race(
    db.pool,
    'accounts',
    d.id,
    later.map((x) => x.request),
  );
  expect(both.map((r) => r.status)).toEqual([200, 200]);
  const slots = (await db.pool.query('SELECT * FROM orders WHERE driver_id=$1 ORDER BY busy_from', [d.id]))
    .rows;
  expect(slots).toHaveLength(3);
  for (const [i, s] of slots.entries()) {
    expect(s.arrival_at).toEqual(s.scheduled_at);
    expect(+s.busy_until - +s.busy_from).toBe(55 * 60000);
    if (i) expect(+s.busy_from).toBeGreaterThanOrEqual(+slots[i - 1].busy_until);
  }
});
it('blocks a second immediate commitment and an immediate job extending into a reservation', async () => {
  const { client: d } = await driver();
  const near = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Africa/Cairo',
    dateStyle: 'short',
    timeStyle: 'short',
  })
    .format(Date.now() + 45 * 60000)
    .replace(' ', 'T');
  const now = await order(),
    next = await order(b, { scheduledAt: near }),
    other = await order();
  const q = (await bid(d, now).expect(200)).body;
  await choose(b, next, (await bid(d, next).expect(200)).body).expect(200);
  await choose(a, now, q).expect(409);
  expect((await get(a, 'orders/' + now + '/offers')).body).toEqual([]);
  const { client: free } = await driver();
  await choose(a, other, (await bid(free, other).expect(200)).body).expect(200);
  await bid(free, now).expect(409);
});
it('rejects duplicate and stale versions, offline drivers and suspended drivers even with an open session', async () => {
  const d = await driver(),
    id = await order();
  const q = (await bid(d.client, id).expect(200)).body;
  await bid(d.client, id).expect(409);
  const newer = (await bid(d.client, id, { replaceId: q.id, pricePiasters: 12000 }).expect(200)).body;
  expect(newer.id).not.toBe(q.id);
  expect((await choose(a, id, q).expect(409)).body.error).toBe('quoteChanged');
  await choose(a, id, { ...newer, pricePiasters: q.pricePiasters }).expect(409);
  await online(d.client, false);
  await choose(a, id, newer).expect(409);
  await online(d.client);
  await review(d.id, 2, 'suspended');
  await get(d.client, 'driver/market').expect(403);
  await choose(a, id, newer).expect(409);
  expect((await rows([id]))[0].driver_id).toBeNull();
});
it('expires on database time even while waiting for a driver row lock', async () => {
  const d = await driver(),
    id = await order(),
    q = (await bid(d.client, id).expect(200)).body;
  const {
    rows: [{ minutes }],
  } = await db.pool.query(
    'SELECT extract(epoch from expires_at-issued_at)/60 AS minutes FROM offers WHERE id=$1',
    [q.id],
  );
  expect(Number(minutes)).toBe(15);
  await db.pool.query(
    "UPDATE offers SET expires_at=clock_timestamp()+interval '400 milliseconds' WHERE id=$1",
    [q.id],
  );
  const [res] = await race(db.pool, 'accounts', d.id, [choose(a, id, q)], 500);
  expect(res.status).toBe(409);
  expect(res.body.error).toBe('quoteExpired');
  expect((await get(a, 'orders/' + id + '/offers')).body).toEqual([]);
  expect((await rows([id]))[0].busy_from).toBeNull();
});

it('exposes declared transfer details only after wallet confirmation and freezes them across approved edits', async () => {
  const wallet = '01511112345';
  const d = await driver(['ride'], wallet);
  const id = await order(a, { payment: 'wallet' });
  const q = (await bid(d.client, id).expect(200)).body;
  const pending = (await get(a, 'orders/' + id + '/offers').expect(200)).body;
  expect(pending).toHaveLength(1);
  expect(JSON.stringify(pending)).not.toContain(wallet);
  expect((await get(a, 'orders/' + id)).body.confirmation).toBeUndefined();
  const saved = (await choose(a, id, q).expect(200)).body;
  expect(saved.confirmation.walletPhone).toBe(wallet);
  expect(saved.request.other.name).toBe('مستفيد');
  await post(d.client, 'driver/apply', {
    name: 'تعديل',
    village: 'المعادي',
    vehicle: 'مركبة أخرى',
    services: ['ride'],
    payments: ['cash'],
    document: true,
  }).expect(200);
  await post(admin, 'admin/decision', {
    id: d.id,
    kind: 'change',
    version: 3,
    status: 'approved',
    reason: 'موافقة',
  }).expect(200);
  expect((await choose(a, id, q).expect(200)).body.confirmation).toEqual(saved.confirmation);
  await get(b, 'orders/' + id).expect(404);
});
it('one live version under concurrent submits, rechecks server village grants and configured lifetime', async () => {
  const d = await driver();
  const id = await order(a, { pickup: destination, destination: pickup });
  await db.pool.query(
    "UPDATE accounts SET temporary_village=$2,temporary_until=now()+interval '10 minutes' WHERE id=$1",
    [d.id, destination.villageId],
  );
  const old = (await get(admin, 'coverage')).body;
  await post(admin, 'admin/coverage', {
    version: old.version,
    kind: 'policy',
    data: { ...old.policy, offerMinutes: 4 },
    reason: 'اختبار مدة العرض',
  }).expect(200);
  const pair = await race(db.pool, 'orders', id, [bid(d.client, id), bid(d.client, id)]);
  expect(pair.map((r) => r.status).sort()).toEqual([200, 409]);
  const q = pair.find((r) => r.status === 200)!.body;
  const result = await db.pool.query(
    "SELECT expires_at-issued_at=interval '4 minutes' AS configured FROM offers WHERE order_id=$1 AND status='active'",
    [id],
  );
  expect(result.rows).toEqual([{ configured: true }]);
  await db.pool.query('UPDATE accounts SET temporary_until=now() WHERE id=$1', [d.id]);
  await choose(a, id, q).expect(409);
  expect((await get(a, 'orders/' + id + '/offers')).body).toEqual([]);
});
