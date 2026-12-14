import { it, expect } from 'vitest';
import { db, driver, a, b, order, choose, bid, get, post } from './offer-fixture.js';
async function booking(day: number) {
  const d = await driver();
  const id = await order(a, { scheduledAt: '2090-06-' + day + 'T12:00' });
  const q = (await bid(d.client, id).expect(200)).body;
  await choose(a, id, q).expect(200);
  const { scheduled_at: service, notice_due_at: due } = (
    await db.pool.query('SELECT scheduled_at,notice_due_at FROM orders WHERE id=$1', [id])
  ).rows[0];
  return { id, service, due, d };
}
const notices = async (id: number) =>
  (await db.pool.query('SELECT event FROM notifications WHERE order_id=$1 ORDER BY id', [id])).rows.map(
    (r) => r.event,
  );
const count = async (id: number) => (await notices(id)).filter((n) => n === 'reminder').length;
it('catches up once with competing workers and drops cancelled and past bookings', async () => {
  const { processDue } = await import('../src/deadlines.js');
  const past = await booking(10),
    cancel = await booking(11),
    live = await booking(12),
    later = await booking(13);
  await post(a, 'orders/' + cancel.id + '/actions', {
    action: 'cancel',
    reason: 'تغيير الموعد',
    version: 0,
  }).expect(200);
  await processDue(past.service);
  expect(await count(past.id)).toBe(0);
  await processDue(new Date(+live.due - 1));
  expect(await count(live.id)).toBe(0);
  expect(await count(cancel.id)).toBe(0);
  const clock = new Date(+live.due + 1000);
  await Promise.all([processDue(clock), processDue(clock)]);
  await processDue(clock);
  expect(await count(live.id)).toBe(2);
  expect(await count(later.id)).toBe(0);
  for (const user of [a, live.d.client]) {
    const n = (await get(user, 'notifications').expect(200)).body.rows.filter(
      (r: any) => r.event === 'reminder' && r.orderId === live.id,
    );
    expect(n).toHaveLength(1);
    expect(Date.parse(n[0].scheduledAt)).toBe(+live.service);
  }
  await post(a, 'orders/' + live.id + '/actions', {
    action: 'cancel',
    reason: 'تغيير الموعد',
    version: 0,
  }).expect(200);
  expect((await get(a, 'notifications')).body.rows.some((r: any) => r.event === 'reminder')).toBe(false);
});
it('notifies actual revisions and affected drivers, replay never duplicates assignment', async () => {
  const d = await driver(),
    r = await driver(),
    id = await order();
  const send = async (patch: object) => (await bid(d.client, id, patch).expect(200)).body;
  let q = await send({});
  q = await send({ replaceId: q.id });
  q = await send({ replaceId: q.id, eta: 11 });
  q = await send({ replaceId: q.id, eta: 11, pricePiasters: 12000 });
  await bid(r.client, id).expect(200);
  await choose(a, id, q).expect(200);
  await choose(a, id, q).expect(200);
  expect(await notices(id)).toEqual([
    'offer',
    'offerChanged',
    'offerChanged',
    'offer',
    'notChosen',
    'assigned',
    'assigned',
  ]);
  expect((await get(b, 'notifications')).body.unread).toBe(0);
  expect((await get(r.client, 'notifications')).body.rows[0].event).toBe('notChosen');
});

it('confirms inside the lead window and retries the entire pair after a failed insert', async () => {
  const { processDue } = await import('../src/deadlines.js');
  const { env } = await import('../src/db.js');
  const now = (await db.pool.query('SELECT clock_timestamp() t')).rows[0].t;
  const local = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
    .format(+now + 300000)
    .replace(' ', 'T');
  const d = await driver(),
    id = await order(a, { scheduledAt: local });
  const q = (await bid(d.client, id, { eta: 1 }).expect(200)).body;
  const lead = env.BOOKING_REMINDER_SECONDS;
  try {
    env.BOOKING_REMINDER_SECONDS = 600;
    await choose(a, id, q).expect(200);
  } finally {
    env.BOOKING_REMINDER_SECONDS = lead;
  }
  await db.pool.query(`CREATE FUNCTION reject_second() RETURNS trigger LANGUAGE plpgsql AS $$
 BEGIN IF NEW.event='reminder' AND NEW.audience='driver' THEN RAISE EXCEPTION 'test'; END IF; RETURN NEW; END;$$;
 CREATE TRIGGER fail_reminder BEFORE INSERT ON notifications FOR EACH ROW EXECUTE FUNCTION reject_second()`);
  try {
    await expect(processDue()).rejects.toThrow();
    expect(await count(id)).toBe(0);
  } finally {
    await db.pool.query('DROP TRIGGER fail_reminder ON notifications');
  }
  await processDue();
  await processDue();
  expect(await count(id)).toBe(2);
});
