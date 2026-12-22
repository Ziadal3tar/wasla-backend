import { it, expect } from 'vitest';
import {
  db,
  a,
  b,
  post,
  get,
  ride,
  order,
  driver,
  bid,
  contains,
  pickup,
  destination,
  choose,
  rows,
} from './offer-fixture.js';

const custom = { village: 'ساحة الربيع', street: 'عمارة خاصة', notes: 'الدور السابع' };
const end = { village: 'أرض النخيل' };
const send = (body: object) => post(a, 'orders', body).set('Idempotency-Key', crypto.randomUUID());
it('accepts a custom place even before the first driver signs up', async () => {
  const n = await order(a, { pickup: custom, destination: end });
  expect((await rows([n]))[0]).toMatchObject({ status: 'awaiting_offers', destination: null });
});
it('saves a single general label, edits between types, keeps private snapshots and never creates official villages', async () => {
  const count = await db.pool.query('SELECT count(*) FROM villages');
  const { id } = (await post(a, 'addresses', { label: 'بيت', ...end }).expect(200)).body;
  await post(b, 'addresses/' + id + '/remove', {}).expect(404);
  await post(a, 'addresses/' + id, { label: 'بيت', villageId: pickup.villageId }).expect(200);
  expect((await get(a, 'addresses')).body[0].village).toBe(pickup.village);
  await post(a, 'addresses/' + id, { label: 'عمل', ...custom }).expect(200);
  expect((await get(a, 'addresses')).body[0]).toMatchObject({ ...custom, villageId: null });
  const n = await order(a, { pickup: { ...custom, zoneId: pickup.villageId }, destination: end });
  await post(a, 'addresses/' + id + '/remove', {}).expect(200);
  expect((await get(a, 'orders/' + n + '/repeat')).body.request.pickup).toMatchObject(custom);
  expect((await db.pool.query('SELECT count(*) FROM villages')).rows).toEqual(count.rows);
  await post(a, 'addresses', { label: 'فارغ' }).expect(400);
});
it('routes a future free-form trip to one zone, respects driver scope and keeps details private', async () => {
  const one = await driver(),
    two = await driver(),
    other = await driver();
  await db.pool.query('UPDATE accounts SET home_village=$1 WHERE id=$2', [destination.villageId, other.id]);
  const n = await order(a, {
    pickup: custom,
    destination: { village: 'سوق الورد شقة ٣' },
    scheduledAt: '2090-06-12T13:21',
  });
  expect((await rows([n]))[0]).toMatchObject({ origin: pickup.villageId, destination: null });
  const job = await contains(one.client, n);
  expect(job).toMatchObject({ origin: custom.village, destination: 'سوق الورد' });
  expect(JSON.stringify(job)).not.toMatch(/شقة|عمارة|الدور|مستفيد/);
  expect(await contains(other.client, n)).toBeUndefined();
  await bid(other.client, n).expect(409);
  const reject = () => post(one.client, 'driver/orders/' + n + '/decline', { scope: 'public' }).expect(200);
  await Promise.all([reject(), reject()]);
  expect(await contains(one.client, n)).toBeUndefined();
  await bid(one.client, n).expect(409);
  const q = (await bid(two.client, n).expect(200)).body;
  await post(two.client, 'driver/orders/' + n + '/decline', { scope: 'public' }).expect(409);
  await choose(a, n, q).expect(200);
  expect((await get(two.client, 'driver/orders/' + n)).body.request.pickup).toMatchObject(custom);
});
it('enforces an explicit zone and handles typed official names without bypassing stops', async () => {
  const d = await driver();
  const n = await order(a, { pickup: { ...custom, zoneId: destination.villageId }, destination: end });
  expect(await contains(d.client, n)).toBeUndefined();
  await send({ ...ride, pickup: { ...custom, zoneId: crypto.randomUUID() } }).expect(409);
  await db.pool.query('UPDATE villages SET enabled=false WHERE id=$1', [pickup.villageId]);
  try {
    await send({ ...ride, pickup: { village: ' الـمعادي ', zoneId: destination.villageId } }).expect(409);
    await send({ ...ride, pickup: { ...custom, zoneId: pickup.villageId }, destination: end }).expect(409);
  } finally {
    await db.pool.query('UPDATE villages SET enabled=true WHERE id=$1', [pickup.villageId]);
  }
});

it('avoids an occupied zone and resists duplicate submissions after supply changes', async () => {
  const busy = await driver(),
    free = await driver();
  await db.pool.query(
    "update accounts set available=false where driver_status='approved' and id<>all($1::uuid[])",
    [[busy.id, free.id]],
  );
  await db.pool.query('update accounts set home_village=$1 where id=$2', [destination.villageId, free.id]);
  const trip = await order(a);
  const q = (await bid(busy.client, trip).expect(200)).body;
  await choose(a, trip, q).expect(200);
  const key = crypto.randomUUID();
  const sendAgain = () =>
    post(b, 'orders', { ...ride, pickup: custom, destination: end })
      .set('Idempotency-Key', key)
      .expect(200);
  const result = await sendAgain();
  const id = result.body.id;
  expect((await rows([id]))[0].origin).toBe(destination.villageId);
  expect(await contains(free.client, id)).toBeDefined();
  await db.pool.query('update accounts set available=false where id=$1', [free.id]);
  expect((await sendAgain()).body.id).toEqual(id);
});
