import { it, expect } from 'vitest';
import { admin, a, db, get, order, driver, pickup, destination } from './offer-fixture.js';
const url = 'admin/dashboard';
const list = url + '/list?board=';

it('restricts counters and pages using current grants, even with the same session', async () => {
  await get(a, url).expect(403);
  await get(a, list + 'pending').expect(403);
  await db.pool.query("update accounts set can_manage_accounts=false,can_finance=false where role='admin'");
  try {
    expect((await get(admin, url).expect(200)).body).toEqual({
      metrics: { urgent: 0, waiting: 0, open: 0, appealed: 0 },
      villages: [],
    });
    for (const key of ['pending', 'appeals', 'customers', 'debt', 'active'])
      await get(admin, list + key).expect(403);
    await get(admin, list + 'constructor').expect(400);
  } finally {
    await db.pool.query("update accounts set can_manage_accounts=true,can_finance=true where role='admin'");
  }
});
it('paginates unified customers, counts availability toggle and hides private account fields', async () => {
  const d = await driver();
  await db.pool.query(`insert into accounts(phone,name,password_hash,verification)
   select '011900000'||lpad(n::text,2,'0'),'اختبار','unused','pending' from generate_series(1,12)n`);
  await db.pool.query("UPDATE accounts SET can_identity=true WHERE role='admin'");
  expect((await get(admin, url)).body.metrics.verification).toBe(0);
  await db.pool.query(`INSERT INTO identity_documents(id,owner_id,kind,revision,attempt,fingerprint,encrypted)
  SELECT gen_random_uuid(),id,'identity',1,gen_random_uuid(),repeat('x',32)::bytea,repeat('y',40)::bytea
  FROM accounts WHERE phone LIKE '011900000%'`);
  const { metrics } = (await get(admin, url).expect(200)).body;
  expect(metrics).toMatchObject({ approved: 1, available: 1, verification: 12 });
  const first = (await get(admin, list + 'customers').expect(200)).body;
  const last = (await get(admin, list + 'customers&page=2').expect(200)).body;
  const all = [...first.rows, ...last.rows];
  expect(first.total).toBe(metrics.customers);
  expect(first.rows).toHaveLength(10);
  expect(all).toHaveLength(metrics.customers);
  expect(all.filter((x) => x.id === d.id)).toHaveLength(1);
  expect(JSON.stringify(all)).not.toMatch(/password|recovery/);
  expect((await get(admin, list + 'verification&page=2').expect(200)).body.rows).toHaveLength(2);
});
it('uses Cairo creation dates and one origin, and separates urgent, waiting and appealed tickets', async () => {
  const id = await order();
  const other = await order();
  await db.pool.query(
    "update orders set created_at=date_trunc('day',now(),'Africa/Cairo')-interval '1 second' where id=$1",
    [other],
  );
  const query = 'period=today&kind=ride&village=' + pickup.villageId;
  expect((await get(admin, url + '?' + query).expect(200)).body.metrics.active).toBe(1);
  expect((await get(admin, list + 'active&' + query).expect(200)).body).toMatchObject({
    total: 1,
    rows: [{ id }],
  });
  for (const q of ['kind=parcel', 'village=' + destination.villageId]) {
    expect((await get(admin, url + '?' + q).expect(200)).body.metrics.active).toBe(0);
    expect((await get(admin, list + 'active&' + q).expect(200)).body).toEqual({ total: 0, rows: [] });
  }
  const reporter = (await get(a, 'me')).body.id;
  for (const [urgent, status] of [
    [true, 'open'],
    [true, 'waiting'],
    [true, 'appealed'],
    [false, 'open'],
    [true, 'final'],
  ]) {
    await db.pool.query(
      `insert into tickets(order_id,reporter,reason,details,urgent,attempt,fingerprint,status)
    values($1,$2,'service','خاص',$3,gen_random_uuid(),'test',$4)`,
      [id, reporter, urgent, status],
    );
  }
  const home = (await get(admin, url).expect(200)).body;
  expect(home.metrics).toMatchObject({ urgent: 2, waiting: 1, appealed: 1, open: 1 });
  expect(JSON.stringify(home)).not.toMatch(/خاص|phone|reporter|reference/);
  const tickets = (await get(admin, list + 'urgent').expect(200)).body;
  expect(tickets.rows.map((x: { status: string }) => x.status)).toEqual(['appealed', 'open']);
  expect(JSON.stringify(tickets)).not.toContain('خاص');
});
