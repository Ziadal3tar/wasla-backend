import { it, expect } from 'vitest';
import {
  admin,
  a,
  b,
  db,
  post,
  get,
  order,
  driver,
  pickup,
  destination,
  ride,
  bid,
  choose,
  jobs,
} from './offer-fixture.js';
const saved = {
  label: 'البيت',
  villageId: pickup.villageId,
  street: 'شارع خاص',
  landmark: 'مدخل ٣',
  notes: 'الدور الثاني',
};

it('isolates the book by session, preserves addresses on rename and stop, leaves old order intact on deletion', async () => {
  await get(admin, 'addresses').expect(403);
  await post(a, 'addresses', { ...saved, owner_id: crypto.randomUUID() }).expect(400);
  await post(a, 'addresses', { ...saved, street: ' ' }).expect(400);
  await post(a, 'addresses', { ...saved, villageId: crypto.randomUUID() }).expect(400);
  const { id } = (await post(a, 'addresses', saved).expect(200)).body;
  const [home] = (await get(a, 'addresses').expect(200)).body;
  expect(home).toMatchObject({ ...saved, id, village: pickup.village, area: 'القاهرة' });
  expect((await get(b, 'addresses')).body).toEqual([]);
  await post(b, 'addresses/' + id, saved).expect(404);
  await post(b, 'addresses/' + id + '/remove', {}).expect(404);
  const input = {
    ...ride,
    pickup: { ...pickup, street: home.street, notes: home.notes, landmark: home.landmark },
  };
  const n = await order(a, {}, input);
  await get(b, 'orders/' + n + '/repeat').expect(404);
  await get(admin, 'orders/' + n + '/repeat').expect(403);
  await post(a, 'addresses/' + id, { ...saved, street: 'عنوان جديد' }).expect(200);
  await db.pool.query("UPDATE villages SET name='قرية متوقفة',enabled=false WHERE id=$1", [pickup.villageId]);
  try {
    expect((await get(a, 'addresses')).body[0]).toMatchObject({
      street: 'عنوان جديد',
      village: 'قرية متوقفة',
    });
    await post(a, 'orders', input).set('Idempotency-Key', crypto.randomUUID()).expect(409);
    await post(a, 'addresses/' + id + '/remove', {}).expect(200);
    expect((await get(a, 'addresses')).body).toEqual([]);
    expect((await get(a, 'orders/' + n + '/repeat')).body.request.pickup).toMatchObject(input.pickup);
    expect((await get(a, 'orders/' + n)).body.request.pickup).toMatchObject(input.pickup);
  } finally {
    await db.pool.query('UPDATE villages SET name=$2,enabled=true WHERE id=$1', [
      pickup.villageId,
      pickup.village,
    ]);
  }
});
it('separates historical quote from proposal, omits assignment and protects address fields before confirmation', async () => {
  const d = await driver();
  const n = await order(a, { pickup: { ...pickup, street: saved.street, notes: saved.notes } });
  expect(JSON.stringify(await jobs(d.client))).not.toMatch(/شارع خاص|الدور الثاني/);
  (await bid(d.client, n, { pricePiasters: 15200 }).expect(200)).body;
  const offer = (
    await db.pool.query('select id,price_piasters as "pricePiasters" from offers where order_id=$1', [n])
  ).rows[0];
  await choose(a, n, offer).expect(200);
  await get(d.client, 'orders/' + n + '/repeat').expect(404);
  const source = (await get(a, 'orders/' + n + '/repeat').expect(200)).body;
  expect(source).toEqual({
    id: n,
    pricePiasters: 10050,
    agreedPiasters: 15200,
    budgetPiasters: null,
    scheduled: false,
    request: expect.objectContaining({ kind: 'ride', passengers: 2 }),
  });
  expect(JSON.stringify(source)).not.toMatch(
    /favoriteId|driverId|offerId|execution|confirmation|scheduledAt|commission/,
  );
  expect((await db.pool.query('select count(*)::int n from orders where id=$1', [n])).rows[0].n).toBe(1);
});
