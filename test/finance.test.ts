import { beforeAll, afterAll, expect, it } from 'vitest';
import request from 'supertest';
import type { Pool } from 'pg';
import sharp from 'sharp';
import { sandbox } from './sandbox.js';
import { race } from './lock-race.js';
type Agent = ReturnType<typeof request.agent>;
let db: Awaited<ReturnType<typeof sandbox>>,
  admin: Agent,
  otherAdmin: Agent,
  owner: Agent,
  legacyId: string,
  proof: string;
const post = (a: Agent, path: string, data: object) =>
  a
    .post('/api/' + path)
    .set('Origin', process.env.ORIGIN!)
    .send(data);
const get = (a: Agent, path: string) => a.get('/api/' + path);
const uuid = () => crypto.randomUUID();
const home = { village: 'المعادي', villageId: '10000000-0000-4000-8000-000000000003', landmark: 'ميدان' };
const requestBody = {
  kind: 'ride',
  pickup: home,
  destination: home,
  passengers: 1,
  luggage: '',
  payment: 'cash',
  other: null,
  pricePiasters: 7500,
};
async function beforeFinance(pool: Pool) {
  await pool.query("INSERT INTO regions(name) VALUES('القاهرة')");
  await pool.query(
    "INSERT INTO villages(id,name,name_key,area,enabled,restricted) VALUES($1,'المعادي','المعادي','القاهرة',true,false)",
    [home.villageId],
  );
  const users = (
    await pool.query(
      `INSERT INTO accounts(phone,name,password_hash,driver_status,profile) VALUES
 ('01030000001','سائق سابق',$1,'approved','{"name":"سائق سابق"}'),('01030000002','العميل',$2,NULL,NULL) RETURNING id`,
      [uuid(), uuid()],
    )
  ).rows;
  legacyId = users[0].id;
  for (const amount of [2575, 0]) {
    const id = (
      await pool.query(
        `INSERT INTO orders(owner_id,attempt,fingerprint,kind,origin,destination,price_piasters,commission_piasters,details,terms)
 VALUES($1,gen_random_uuid(),'old','ride',$2,$2,7500,$3,$4,'{"latenessMinutes":30}') RETURNING id`,
        [users[1].id, home.villageId, amount, requestBody],
      )
    ).rows[0].id;
    const q = (
      await pool.query(
        "INSERT INTO offers(order_id,driver_id,price_piasters,eta,issued_at,expires_at,status) VALUES($1,$2,7000,5,now(),now()+interval '1 hour','selected') RETURNING id",
        [id, legacyId],
      )
    ).rows[0].id;
    await pool.query(
      `UPDATE orders SET status='completed',driver_id=$2,offer_id=$3,agreed_piasters=7000,confirmed_at=now(),busy_from=now(),arrival_at=now()+interval '5 minutes',busy_until=now()+interval '40 minutes',
 driver_contact='{}',execution='{"phase":"completed","version":3}',released_at=now() WHERE id=$1`,
      [id, legacyId, q],
    );
    await pool.query(
      'INSERT INTO order_events VALUES($1,3,$2,\'driver\',now(),\'{"action":"complete","version":2}\',\'completed\')',
      [id, legacyId],
    );
    await pool.query('INSERT INTO driver_commissions VALUES($1,$2,$3,now(),3)', [id, legacyId, amount]);
    // One legacy dispute still needs review. The other was resolved before tickets existed.
    await pool.query(
      `INSERT INTO order_events VALUES($1,4,$2,'customer',now(),'{"action":"disputeCompletion","version":3,"reason":"متابعة قديمة"}','completed')`,
      [id, users[1].id],
    );
    if (!amount)
      await pool.query(
        `INSERT INTO order_events VALUES($1,5,$2,'admin',now(),'{"action":"resolve","version":4,"reason":"مراجعة سابقة"}','completed')`,
        [
          id,
          (
            await pool.query(
              "INSERT INTO accounts(phone,name,password_hash,role) VALUES('01530000101','إدارة سابقة',$1,'admin') RETURNING id",
              [uuid()],
            )
          ).rows[0].id,
        ],
      );
    await pool.query('UPDATE orders SET execution=$2 WHERE id=$1', [
      id,
      { phase: 'completed', version: amount ? 4 : 5, followUp: amount ? 'completion' : 'resolved' },
    ]);
  }
}
let n = 0;
async function register() {
  const a = request.agent(db.app);
  const { body } = await post(a, 'auth/register', {
    phone: '011' + String(++n).padStart(8, '0'),
    password: uuid(),
  }).expect(200);
  return { a, id: body.id as string };
}
async function driver() {
  const d = await register();
  await post(d.a, 'driver/apply', {
    name: 'سائق تجريبي',
    village: home.village,
    vehicle: 'سيارة',
    services: ['ride'],
    payments: ['cash'],
    document: true,
  }).expect(200);
  await post(admin, 'admin/decision', {
    id: d.id,
    version: 1,
    kind: 'driver',
    status: 'approved',
    reason: 'مراجعة',
  }).expect(200);
  await post(d.a, 'driver/availability', { available: true }).expect(200);
  return d;
}
async function offer(d: Agent, scheduledAt: string | null = null) {
  const id = (
    await post(owner, 'orders', { ...requestBody, scheduledAt })
      .set('Idempotency-Key', uuid())
      .expect(200)
  ).body.id as number;
  const q = (await post(d, 'driver/orders/' + id + '/offers', { eta: 5, pricePiasters: 7000 }).expect(200))
    .body;
  return {
    id,
    confirm: () =>
      post(owner, 'orders/' + id + '/confirm', { offerId: q.id, pricePiasters: q.pricePiasters }),
  };
}
async function complete(d: Agent, id?: number) {
  if (!id) {
    const job = await offer(d);
    await job.confirm().expect(200);
    id = job.id;
  }
  for (const [version, action] of ['arrive', 'start', 'complete'].entries())
    await post(d, 'orders/' + id + '/actions', { version, action }).expect(200);
  return id;
}
const report = async (d: Agent) => (await get(d, 'driver/finance').expect(200)).body;
const submit = (amount: number, ref: string | null = null, kind = 'partial') => ({
  amount,
  reference: ref,
  kind,
  methodId: 1,
  proof,
  attempt: uuid(),
});
const settle = async (
  d: Agent,
  amount: number,
  ref: string | null = null,
  kind = 'partial',
): Promise<number> => (await post(d, 'driver/settlements', submit(amount, ref, kind)).expect(200)).body.id;
const review = (a: Agent, id: number, ref: string | null = null) =>
  post(a, 'admin/settlements/' + id + '/decision', {
    approved: true,
    confirmed: true,
    verifiedReference: ref,
    reason: 'اعتماد تجريبي',
  });
const dbProof = async (driver: string) =>
  (
    await db.pool.query(
      `SELECT debt::int,paid::int,(SELECT count(*)::int FROM finance_entries WHERE driver_id=$1 AND kind='payment') payments FROM driver_balances WHERE driver_id=$1`,
      [driver],
    )
  ).rows[0];
beforeAll(async () => {
  db = await sandbox(false, beforeFinance, async (pool) => {
    await pool.query(`INSERT INTO ticket_events(ticket_id,version,actor,kind,attempt,fingerprint,body,plan)
 SELECT id,1,(SELECT id FROM accounts WHERE role='admin'),'decide',gen_random_uuid(),'old','قرار قديم','{"kind":"none"}' FROM tickets;
 INSERT INTO ticket_events(ticket_id,version,actor,kind,attempt,fingerprint,body)
 SELECT id,2,reporter,'appeal',gen_random_uuid(),'old','اعتراض قديم' FROM tickets;
 UPDATE tickets SET version=2,status='appealed',appeal_until='2099-01-01T00:00:00Z'`);
  });
  admin = request.agent(db.app);
  otherAdmin = request.agent(db.app);
  const phone = '01298767676';
  await db.pool.query(
    "INSERT INTO accounts(phone,name,password_hash,role) SELECT $1,'إدارة ثانية',password_hash,'admin' FROM accounts WHERE phone=$2",
    [phone, db.admin.phone],
  );
  await post(admin, 'auth/login', db.admin).expect(200);
  await post(otherAdmin, 'auth/login', { ...db.admin, phone }).expect(200);
  owner = (await register()).a;
  proof = (
    await sharp({ create: { width: 32, height: 32, channels: 3, background: '#FFAA22' } })
      .png()
      .toBuffer()
  ).toString('base64');
});
afterAll(async () => {
  await db?.close();
});
it('010 maps a legacy appeal only to its actual author, preserving its deadline across reruns', async () => {
  const rows = await db.pool.query(`SELECT a.actor=t.reporter AS own,d.kind, t.appeal_until AS deadline
 FROM ticket_appeals a JOIN ticket_events d ON d.id=a.decision_id JOIN tickets t ON t.id=d.ticket_id`);
  expect(rows.rows).toEqual([{ own: true, kind: 'decide', deadline: new Date('2099-01-01T00:00:00Z') }]);
});
it('009 imports only pending execution disputes once on upgrade and leaves legacy admins without review access', async () => {
  const tickets = await db.pool.query(
    `SELECT order_id,reason,source_version,reporter=owner_id AS owner
    FROM tickets JOIN orders ON orders.id=tickets.order_id WHERE driver_id=$1`,
    [legacyId],
  );
  expect(tickets.rows).toEqual([{ order_id: 1, reason: 'completion', source_version: 4, owner: true }]);
  expect((await db.pool.query("SELECT can_review FROM accounts WHERE phone='01530000101'")).rows).toEqual([
    { can_review: false },
  ]);
});
it('upgrades paid-rate and free 005 accruals once across migration reruns and protects original amounts', async () => {
  const s = (await get(admin, 'admin/finance/' + legacyId).expect(200)).body;
  expect(s.balance).toMatchObject({ rides: 2, commissions: 2575, debt: 2575 });
  expect(s.entries.rows.map((r: { amount: number }) => r.amount).sort()).toEqual([0, 2575]);
  expect((await db.pool.query("SELECT * FROM migrations WHERE name='006_finance.sql'")).rowCount).toBe(1);
  await expect(db.pool.query('DELETE FROM driver_commissions WHERE order_id=1')).rejects.toThrow(
    'Append-only',
  );
  await expect(db.pool.query('UPDATE orders SET commission_piasters=99 WHERE id=1')).rejects.toThrow(
    'Append-only',
  );
});
it('private decoded proof, rollback on failed storage, safe retries, rejection and full settlement', async () => {
  const d = await driver(),
    other = await driver();
  await complete(d.a);
  const body = submit(2000, 'TEST-01', 'full');
  for (const bad of [
    Buffer.from('not a screenshot'),
    Buffer.from('89504e470d0a1a0a', 'hex'),
    Buffer.alloc(2097153),
  ]) {
    await post(d.a, 'driver/settlements', { ...body, proof: bad.toString('base64') }).expect(400);
  }
  await db.pool.query(
    'ALTER TABLE settlements ADD CONSTRAINT simulate_failure CHECK (amount_piasters<>2000) NOT VALID',
  );
  try {
    await post(d.a, 'driver/settlements', body).expect(503);
  } finally {
    await db.pool.query('ALTER TABLE settlements DROP CONSTRAINT simulate_failure');
  }
  expect((await report(d.a)).settlements.rows).toEqual([]);
  const id = (await post(d.a, 'driver/settlements', body).expect(200)).body.id;
  expect((await post(d.a, 'driver/settlements', body).expect(200)).body.id).toBe(id);
  await post(d.a, 'driver/settlements', { ...body, reference: 'TEST-02' }).expect(409);
  const path = 'settlements/' + id + '/proof';
  await get(other.a, path).expect(404);
  await get(owner, path).expect(404);
  await get(other.a, 'admin/finance/' + d.id).expect(403);
  await get(other.a, 'driver/finance?driver=' + d.id).expect(400);
  expect((await report(other.a)).balance.debt).toBe(0);
  await request(db.app)
    .get('/api/' + path)
    .expect(401);
  for (const a of [d.a, admin]) {
    const r = await get(a, path).expect(200);
    expect(r.type).toBe('image/jpeg');
    expect(r.headers['cache-control']).toBe('no-store');
    expect((await sharp(r.body).metadata()).width).toBe(32);
  }
  await post(admin, 'admin/settlements/' + id + '/decision', {
    approved: true,
    reason: 'اعتماد تجريبي',
    verifiedReference: 'TEST-01',
  }).expect(400);
  await post(admin, 'admin/settlements/' + id + '/decision', {
    approved: false,
    reason: 'التحويل غير ظاهر',
  }).expect(200);
  expect((await report(d.a)).settlements.rows[0]).toMatchObject({
    status: 'rejected',
    reason: 'التحويل غير ظاهر',
  });
  await review(admin, id, 'TEST-01').expect(409);
  expect(await dbProof(d.id)).toEqual({ debt: 2000, paid: 0, payments: 0 });
  await review(admin, await settle(d.a, 2000, 'TEST-01', 'full'), 'TEST-01').expect(200);
  expect(await dbProof(d.id)).toEqual({ debt: 0, paid: 2000, payments: 1 });
});
it('serializes repeated approval and returns the same result after response loss', async () => {
  const d = await driver();
  await complete(d.a);
  const id = await settle(d.a, 1500);
  const pair = await race(db.pool, 'accounts', d.id, [review(admin, id), review(admin, id)]);
  expect(pair.map((r) => r.status)).toEqual([200, 200]);
  await review(admin, id).expect(200);
  expect(await dbProof(d.id)).toEqual({ debt: 500, paid: 1500, payments: 1 });
  await expect(
    db.pool.query('UPDATE settlement_decisions SET approved=false WHERE settlement_id=$1', [id]),
  ).rejects.toThrow('Append-only');
});
it('two administrators cannot both apply 3000 against 4000; excess remains pending with proof', async () => {
  const d = await driver();
  await complete(d.a);
  await complete(d.a);
  const ids = [await settle(d.a, 3000), await settle(d.a, 3000)];
  const pair = await race(db.pool, 'accounts', d.id, [review(admin, ids[0]), review(otherAdmin, ids[1])]);
  expect(pair.map((r) => r.status).sort()).toEqual([200, 409]);
  const i = pair.findIndex((r) => r.status === 409);
  expect(pair[i].body.error).toBe('exceedsDebt');
  const detail = (await get(admin, 'admin/settlements/' + ids[i]).expect(200)).body;
  expect(detail.settlement).toMatchObject({ status: 'pending', amount: 3000 });
  await get(admin, 'settlements/' + ids[i] + '/proof').expect(200);
  expect(await dbProof(d.id)).toEqual({ debt: 1000, paid: 3000, payments: 1 });
});
it('enforces verified reference uniqueness across settlement IDs and drivers on the same channel and destination', async () => {
  const d = await driver(),
    e = await driver();
  await complete(d.a);
  await complete(e.a);
  const x = await settle(d.a, 500, 'Transfer-٣٠'),
    y = await settle(e.a, 500, 'TRANSFER30');
  await review(admin, x, 'Transfer-٣٠').expect(200);
  expect((await review(admin, y, 'TRANSFER30').expect(409)).body.error).toBe('duplicateTransfer');
  expect(await dbProof(e.id)).toEqual({ debt: 2000, paid: 0, payments: 0 });
});
it('blocks stale offers at the exact limit, honors booked service and frozen amount, restores eligibility and rechecks suspension', async () => {
  const d = await driver();
  await complete(d.a);
  const future = await offer(d.a, '2090-05-01T10:00');
  await future.confirm().expect(200);
  const pending = await offer(d.a);
  await complete(d.a);
  const config = (await get(admin, 'coverage')).body;
  const update = (v: number, policy: object) =>
    post(admin, 'admin/coverage', { kind: 'policy', version: v, data: policy, reason: 'اختبار الحد' }).expect(
      200,
    );
  await update(config.version, {
    ...config.policy,
    debtLimit: 4000,
    commissionPiasters: { ...config.policy.commissionPiasters, ride: 5000 },
  });
  try {
    expect((await get(d.a, 'driver/market')).body).toMatchObject({ blocked: true, jobs: [], debt: 4000 });
    await post(d.a, 'driver/orders/' + pending.id + '/offers', { eta: 1, pricePiasters: 7000 }).expect(409);
    expect((await get(owner, 'orders/' + pending.id + '/offers')).body).toEqual([]);
    expect((await pending.confirm().expect(409)).body).toEqual({ error: 'ineligible' });
    await db.pool.query(
      "UPDATE orders SET confirmed_at=now()-interval '1 hour',busy_from=now()-interval '10 minutes',scheduled_at=now()-interval '5 minutes',arrival_at=now()-interval '5 minutes',busy_until=now()+interval '40 minutes' WHERE id=$1",
      [future.id],
    );
    await complete(d.a, future.id);
    expect(await dbProof(d.id)).toMatchObject({ debt: 6000 });
    await review(admin, await settle(d.a, 3000)).expect(200);
    expect((await get(d.a, 'driver/market')).body.blocked).toBe(false);
    await post(d.a, 'driver/availability', { available: false }).expect(200);
    await pending.confirm().expect(409);
    await post(d.a, 'driver/availability', { available: true }).expect(200);
    await post(admin, 'admin/decision', {
      id: d.id,
      kind: 'driver',
      status: 'suspended',
      version: 2,
      reason: 'اختبار',
    }).expect(200);
    await pending.confirm().expect(409);
    await get(d.a, 'driver/finance').expect(200);
  } finally {
    await update(config.version + 1, config.policy);
  }
});
it('serializes correction and confirmation, audits actor, prevents negative balance and paginates', async () => {
  const d = await driver(),
    original = await complete(d.a),
    job = await offer(d.a);
  const adjust = (amount: number, attempt = uuid()) =>
    post(admin, 'admin/finance/' + d.id + '/corrections', {
      attempt,
      id: original,
      source: 'commission',
      amount,
      reason: 'تصحيح موثق',
    });
  const key = uuid();
  const pair = await race(db.pool, 'accounts', d.id, [adjust(4000, key), job.confirm()]);
  expect(pair[0].status).toBe(200);
  expect([200, 409]).toContain(pair[1].status);
  await adjust(4000, key).expect(200);
  const saved = (await db.pool.query('SELECT status FROM orders WHERE id=$1', [job.id])).rows[0];
  expect(saved.status).toBe(pair[1].status === 200 ? 'assigned' : 'awaiting_offers');
  expect(await dbProof(d.id)).toMatchObject({ debt: 6000 });
  await adjust(-6001).expect(409);
  for (let i = 0; i < 9; i++) await adjust(-1).expect(200);
  const first = await report(d.a),
    last = (await get(d.a, 'driver/finance?page=1')).body;
  expect(first.balance).toMatchObject({ commissions: 2000, corrections: 3991, debt: 5991 });
  expect(first.entries.rows).toHaveLength(10);
  expect(first.entries.more).toBe(true);
  expect(first.entries.rows[0]).toMatchObject({
    commissionId: original,
    reason: 'تصحيح موثق',
    actor: expect.any(String),
    postedAt: expect.any(String),
  });
  expect(last.entries.rows).toHaveLength(1);
  expect(last.entries.rows[0]).toMatchObject({ kind: 'commission', amount: 2000 });
});

it('reads the debt committed while confirmation was waiting for the driver lock', async () => {
  const d = await driver(),
    commission = await complete(d.a),
    pending = await offer(d.a);
  const c = await db.pool.connect();
  await c.query('BEGIN');
  await c.query('SELECT id FROM accounts WHERE id=$1 FOR UPDATE', [d.id]);
  const response = pending.confirm().then((r) => r);
  try {
    await expect
      .poll(async () =>
        Number(
          (
            await db.pool.query(
              "SELECT count(*) n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'",
            )
          ).rows[0].n,
        ),
      )
      .toBe(1);
    await c.query(
      `INSERT INTO finance_corrections(attempt,actor,commission_id,amount_piasters,reason)
    SELECT gen_random_uuid(),id,$1,4000,'اختبار قيد أثناء الانتظار' FROM accounts WHERE phone=$2`,
      [commission, db.admin.phone],
    );
    await c.query('COMMIT');
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
  const r = await response;
  expect(r.status).toBe(409);
  expect(r.body).toEqual({ error: 'ineligible' });
  expect(
    (await db.pool.query('SELECT status,driver_id FROM orders WHERE id=$1', [pending.id])).rows[0],
  ).toEqual({ status: 'awaiting_offers', driver_id: null });
});
it('corrections reference only approved payments of the same driver and never overwrite the decision', async () => {
  const d = await driver(),
    other = await driver();
  await complete(d.a);
  const id = await settle(d.a, 1200);
  const adjust = (driver: string) =>
    post(admin, 'admin/finance/' + driver + '/corrections', {
      source: 'payment',
      id,
      amount: 100,
      attempt: uuid(),
      reason: 'مراجعة مبلغ معتمد',
    });
  await adjust(d.id).expect(404);
  await review(admin, id).expect(200);
  await adjust(other.id).expect(404);
  await adjust(d.id).expect(200);
  expect((await report(d.a)).balance).toMatchObject({
    commissions: 2000,
    paid: 1200,
    corrections: 100,
    debt: 900,
  });
  expect((await get(admin, 'admin/settlements/' + id)).body.settlement).toMatchObject({
    status: 'approved',
    amount: 1200,
    reason: 'اعتماد تجريبي',
  });
});
it('keeps the original collection destination and deduplicates references across renamed wallet settings', async () => {
  const d = await driver();
  await complete(d.a);
  const method = async (destination: string) =>
    (
      await post(admin, 'admin/collection', {
        channel: 'wallet',
        destination,
        label: 'حساب اختبار اصطناعي',
      }).expect(200)
    ).body.id;
  const issue = async (methodId: number) =>
    (await post(d.a, 'driver/settlements', { ...submit(500, 'MOV-500'), methodId }).expect(200)).body.id;
  const original = await method('01000000000'),
    id = await issue(original);
  const renamed = await method('00201000000000');
  await post(d.a, 'driver/settlements', { ...submit(500), methodId: original }).expect(409);
  expect((await get(admin, 'admin/settlements/' + id)).body.settlement.destination).toBe('01000000000');
  await review(admin, id, 'MOV-500').expect(200);
  const second = await issue(renamed);
  expect((await review(admin, second, 'MOV-500').expect(409)).body.error).toBe('duplicateTransfer');
});

it('dashboard card amounts match statement balances and filtered pages including legacy and corrected charges',async()=>{
  const totals=(await db.pool.query(`SELECT sum(commissions)::int commissions,sum(paid)::int paid,sum(debt)::int debt FROM driver_balances`)).rows[0];
  const {metrics}=(await get(admin,'admin/dashboard').expect(200)).body;
  expect(metrics).toMatchObject(totals);
  for(const key of Object.keys(metrics)){
    const page=(await get(admin,'admin/dashboard/list?board='+key).expect(200)).body;
    if(Object.hasOwn(totals,key))expect(page.amount).toBe(totals[key]);
    else expect(page.total).toBe(metrics[key]);
    expect(page.rows.length).toBe(Math.min(10,page.total));
  }
});
