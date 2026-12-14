import { it, expect } from 'vitest';
import { race } from './lock-race.js';
import { db, a, b, order, driver, post, get, bid, choose, contains, common } from './offer-fixture.js';
const cancel = (id: number, who = a) => post(who, 'orders/' + id + '/cancel-pending', {});
async function snapshot(id: number) {
  return (
    await db.pool.query(
      `SELECT status,
 (SELECT array_agg(status ORDER BY status) FROM offers WHERE order_id=o.id) AS quotes,
 (SELECT count(*)::int FROM order_events WHERE order_id=o.id) AS events,
 (SELECT count(*)::int FROM order_events WHERE order_id=o.id AND actor_id=o.owner_id AND actor='customer'
 AND command->>'action'='cancel' AND happened_at=o.released_at AND phase='cancelled') AS cancellations,
 (SELECT count(*)::int FROM notifications WHERE order_id=o.id) AS notices,
 (SELECT count(*)::int FROM driver_commissions WHERE order_id=o.id) AS fees,
 (SELECT count(*)::int FROM violations WHERE order_id=o.id) AS penalties,
 (status='assigned' AND driver_id IS NOT NULL AND busy_until IS NOT NULL)::int AS commitments
 FROM orders o WHERE id=$1`,
      [id],
    )
  ).rows[0];
}
const cancelled = {
  status: 'cancelled',
  quotes: null,
  events: 1,
  cancellations: 1,
  notices: 0,
  fees: 0,
  penalties: 0,
  commitments: 0,
};
for (const first of ['cancel', 'confirm']) {
  it(first + ' locks first on separate connections', async () => {
    const d = await driver(),
      rival = await driver(),
      id = await order();
    const q = (await bid(d.client, id).expect(200)).body;
    await bid(rival.client, id).expect(200);
    const actions = [cancel(id), choose(a, id, q)];
    if (first === 'confirm') actions.reverse();
    const replies = await race(db.pool, 'orders', id, actions, 0, true);
    expect(replies.map((r) => r.status)).toEqual([200, 409]);
    const state = await snapshot(id);
    console.log(first, id, state);
    expect(state).toEqual(
      first === 'cancel'
        ? { ...cancelled, quotes: ['closed', 'closed'],notices:4 }
        : {
            ...cancelled,
            status: 'assigned',
            events: 0,
            cancellations: 0,
            quotes: ['closed', 'selected'],
            notices: 5,
            commitments: 1,
          },
    );
    expect(await contains(rival.client, id)).toBeUndefined();
    if (first === 'cancel') {
      expect((await bid(d.client, id).expect(409)).body.error).toBe('orderCancelled');
      const market = (await get(d.client, 'driver/market')).body;
      expect(market.offers.find((o: { orderId: number }) => o.orderId === id).phase).toBe('cancelled');
    } else {
      await post(a, 'orders/' + id + '/actions', {
        version: 0,
        action: 'cancel',
        reason: 'تغيير الموعد',
      }).expect(200);
      await cancel(id).expect(409);
    }
  });
}
it('protects ownership and replays scheduled parcel and shopping without quotes', async () => {
  for (const data of [
    {
      kind: 'parcel',
      parcelDescription: 'ملابس',
      recipientName: 'مستلم',
      recipientPhone: '01000000123',
      payer: 'sender',
    },
    {
      kind: 'shopping',
      budgetPiasters: 30000,
      products: [{ name: 'خبز', quantity: 2 }],
      shop: 'محل',
      alternatives: 'ask',
      funding: 'customer',
    },
  ]) {
    const id = await order(a, { ...data, scheduledAt: '2090-06-12T12:00' }, common);
    await cancel(id, b).expect(404);
    const original = (await cancel(id).expect(200)).body;
    expect(original.cancelledBeforeAssignmentAt).toBeTruthy();
    expect((await cancel(id).expect(200)).body).toEqual(original);
    expect(await snapshot(id)).toEqual(cancelled);
  }
});

it('documents the owner action and serializes duplicate clicks without exposing execution or chat', async () => {
  const spec = (await get(a, 'openapi.json').expect(200)).body;
  expect(spec.paths['/api/orders/{id}/cancel-pending'].post.security).toEqual([{ session: [] }]);
  const id = await order();
  const replies = await race(db.pool, 'orders', id, [cancel(id), cancel(id)]);
  expect(replies.map((r) => r.status)).toEqual([200, 200]);
  expect(replies[0].body).toEqual(replies[1].body);
  expect(replies[0].body.execution).toBeUndefined();
  expect(replies[0].body.confirmation).toBeUndefined();
  expect(await snapshot(id)).toEqual(cancelled);
  await get(a, 'orders/' + id + '/messages').expect(404);
});
