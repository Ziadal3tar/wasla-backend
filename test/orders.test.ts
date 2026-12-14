import {verify} from './identity-fixture.js';
import { beforeAll, afterAll, it, expect } from 'vitest';
import request from 'supertest';
import { sandbox } from './sandbox.js';
let db: Awaited<ReturnType<typeof sandbox>>;
type Agent = ReturnType<typeof request.agent>;
let a: Agent, b: Agent, admin: Agent, legacy: Agent;
const post = (client: Agent, path: string, data: object) =>
  client
    .post('/api/' + path)
    .set('Origin', process.env.ORIGIN!)
    .send(data);
const get = (client: Agent, path: string) => client.get('/api/' + path);
const create = (data: object, key: string = crypto.randomUUID(), client = a) =>
  post(client, 'orders', data).set('Idempotency-Key', key);
const pickup = {
  villageId: '10000000-0000-4000-8000-000000000001',
  village: 'كفر النور',
  landmark: 'المكتبة',
};
const destination = {
  villageId: '10000000-0000-4000-8000-000000000002',
  village: 'العزبة الجديدة',
  landmark: 'المدرسة',
};
const common = { pickup, destination, scheduledAt: null, other: null, payment: 'cash', pricePiasters: 12075 };
const ride = { ...common, kind: 'ride', passengers: 2, luggage: '' };
const shopping = {
  ...common,
  kind: 'shopping',
  products: [{ name: 'لبن', quantity: 2 }],
  alternatives: 'ask',
  budgetPiasters: 50001,
  funding: 'driver',
  shop: '',
};
const parcel = {
  ...common,
  kind: 'parcel',
  parcelDescription: 'كتب',
  recipientName: 'سلمى',
  recipientPhone: '01012345678',
  payer: 'recipient',
};
const config = async () => (await get(admin, 'coverage').expect(200)).body;
async function change(kind: string, data: unknown) {
  const { version } = await config();
  return (await post(admin, 'admin/coverage', { version, kind, data, reason: 'اختبار' }).expect(200)).body;
}
beforeAll(async () => {
  db = await sandbox(true);
  [a, b, admin, legacy] = Array.from({ length: 4 }, () => request.agent(db.app));
  await post(admin, 'auth/login', db.admin).expect(200);
  await post(legacy, 'auth/login', db.legacy).expect(200);
  for (const [i, client] of [a, b].entries())
    await post(client, 'auth/register', { phone: '0111234567' + i, password: crypto.randomUUID() }).expect(
      200,
    );
});
afterAll(async () => {
  await db?.close();
});

it('serializes identical attempts, separates new attempts, enforces ownership and exact admin search', async () => {
  const key = crypto.randomUUID();
  const [one, two] = await Promise.all([create(ride, key), create(ride, key)]);
  expect([one.status, two.status]).toEqual([200, 200]);
  expect(one.body.id).toBe(two.body.id);
  expect(one.body.status).toBe('awaiting_offers');
  const count = async () =>
    Number(
      (await db.pool.query('SELECT count(*) FROM orders WHERE origin=$1', [pickup.villageId])).rows[0].count,
    );
  expect(await count()).toBe(1);
  await create({ ...ride, passengers: 3 }, key).expect(409);
  const replay = await create(ride, key).expect(200);
  expect(replay.body.id).toBe(one.body.id);
  const another = await create(ride).expect(200);
  expect(another.body.id).not.toBe(one.body.id);
  expect(await count()).toBe(2);
  const other = await create(ride, key, b).expect(200);
  expect(await count()).toBe(3);
  expect((await get(a, 'orders')).body.map((o: { id: number }) => o.id)).toEqual([
    another.body.id,
    one.body.id,
  ]);
  expect((await get(b, 'orders')).body.map((o: { id: number }) => o.id)).toEqual([other.body.id]);
  await get(b, 'orders/' + one.body.id).expect(404);
  await get(a, 'orders/' + other.body.id).expect(404);
  await get(b, 'admin/orders').expect(403);
  await get(request.agent(db.app), 'orders').expect(401);
  expect((await get(admin, 'admin/orders?number=' + one.body.id)).body).toEqual([one.body]);
  expect((await get(admin, 'orders/' + one.body.id)).body).toEqual(one.body);
  expect((await db.pool.query('SELECT count(*) FROM orders WHERE attempt=$1', [key])).rows[0].count).toBe(
    '2',
  );
});
it('validates service fields, owner, money and admin boundaries', async () => {
  await post(a, 'orders', ride).expect(400);
  for (const body of [
    { ...ride, ownerId: crypto.randomUUID() },
    { ...ride, passengers: 0 },
    { ...parcel, payer: 'driver' },
    { ...parcel, recipientPhone: '123' },
    { ...shopping, products: [] },
    { ...shopping, products: [{ name: 'x', quantity: 0 }] },
    { ...shopping, alternatives: 'buy' },
    { ...ride, other: { name: '', phone: '01112345678' } },
    { ...ride, pricePiasters: 150.5 },
  ])
    await create(body).expect(400);
  await create(ride, crypto.randomUUID(), admin).expect(403);
  const input = { version: 0, reason: 'اختبار', kind: 'region', data: { area: 'القاهرة', enabled: false } };
  await post(a, 'admin/coverage', input).expect(403);
});
it('interprets Cairo winter and summer instants, rejects past and invalid wall times', async () => {
  for (const [date, utc] of [
    ['2032-01-12T11:30', '2032-01-12T09:30:00.000Z'],
    ['2032-07-12T11:30', '2032-07-12T08:30:00.000Z'],
  ]) {
    const saved = await create({
      ...parcel,
      scheduledAt: date,
      other: { name: 'أحمد', phone: '+201012345678' },
    }).expect(200);
    expect(saved.body.request.scheduledAt).toBe(utc);
    expect(saved.body.request.other.phone).toBe('01012345678');
  }
  for (const date of [
    '2020-01-01T10:00',
    '2032-02-30T12:00',
    '2032-01-12T11:30Z',
    '2032-04-30T00:30',
    '2032-10-28T23:30',
  ])
    await create({ ...ride, scheduledAt: date }).expect(400);
});
it('uses live thresholds, identity review independent of phone, service flags and frozen commission', async () => {
  const p = (await config()).policy;
  await create(shopping).expect(403);
  const saved = await create({ ...shopping, budgetPiasters: 50000 }).expect(200);
  expect(saved.body.commissionPiasters).toBe(2500);
  expect((await get(legacy, 'me')).body.phoneVerified).toBe(false);
  await create(shopping, crypto.randomUUID(), legacy).expect(403);
  await verify(db.pool,legacy,admin);
  const approved = await create(shopping, crypto.randomUUID(), legacy).expect(200);
  const stored = (
    await db.pool.query('SELECT budget_piasters,price_piasters FROM orders WHERE id=$1', [approved.body.id])
  ).rows[0];
  expect(stored).toEqual({ budget_piasters: 50001, price_piasters: 12075 });
  await change('policy', {
    ...p,
    purchaseVerificationLimit: 10000,
    purchaseMax: 40000,
    freeDays: 2,
    enabled: { ...p.enabled, parcel: false },
  });
  await create({ ...shopping, budgetPiasters: 10001 }).expect(403);
  await create(shopping, crypto.randomUUID(), legacy).expect(400);
  await create(parcel).expect(409);
  expect((await create(ride)).body.commissionPiasters).toBe(0);
  expect((await get(a, 'orders/' + saved.body.id)).body.commissionPiasters).toBe(2500);
  await change('policy', p);
});
it('checks directed and local routes, stopped regions and immutable historical addresses', async () => {
  const key = crypto.randomUUID();
  const saved = await create(ride, key).expect(200);
  await create({ ...ride, pickup: destination, destination: pickup }).expect(409);
  const local = { ...ride, destination: pickup };
  await create(local).expect(200);
  const route = { from: pickup.villageId, to: destination.villageId, enabled: false };
  await change('route', { ...route, to: route.from });
  await create(local).expect(409);
  const before = await config();
  await change('route', route);
  expect((await create(ride)).body.error).toBe('route');
  await post(admin, 'admin/coverage', {
    version: before.version,
    kind: 'route',
    data: { ...route, enabled: true },
    reason: 'قديم',
  }).expect(409);
  await change('region', { area: 'ريف الدلتا · تجربة', enabled: false });
  expect((await create(ride)).body.error).toBe('village');
  const v = before.villages.find((item: { id: string }) => item.id === pickup.villageId);
  await change('village', { ...v, name: 'اسم جديد', enabled: false });
  expect((await create(ride, key)).body).toEqual(saved.body);
  for (const client of [admin, a])
    expect((await get(client, 'orders/' + saved.body.id)).body.request.pickup.village).toBe(pickup.village);
});

it('adds villages and independently enables the reverse route, records changes and restores regional access', async () => {
  const area = 'تجربة محلية';
  const x = { id: crypto.randomUUID(), name: 'قرية أولى', area, restricted: true, enabled: true };
  const y = { ...x, id: crypto.randomUUID(), name: 'قرية ثانية' };
  await change('village', x);
  await change('village', y);
  const address = (v: typeof x) => ({ village: v.name, villageId: v.id, landmark: 'الميدان' });
  const request = { ...ride, pickup: address(y), destination: address(x) };
  await change('route', { from: x.id, to: y.id, enabled: true });
  await create(request).expect(409);
  await change('route', { from: y.id, to: x.id, enabled: true });
  await create(request).expect(200);
  await change('region', { area, enabled: false });
  await create(request).expect(409);
  const state = await change('region', { area, enabled: true });
  await create(request).expect(200);
  const log = (await db.pool.query('SELECT count(*) FROM coverage_changes')).rows[0];
  expect(Number(log.count)).toBe(state.version);
});
