import { it, expect } from 'vitest';
import { admin, a, db, get, post, driver, bid, order, register } from './offer-fixture.js';
import request from 'supertest';

it('publishes exactly one version, never leaks publication metadata and ignores stale changes', async () => {
  const page = (await get(a, 'help').expect(200)).body;
  const data = { ...page, reason: 'مراجعة خاصة', content: { ...page.content, faq: 'نص الاختبار' } };
  await post(a, 'admin/help', data).expect(403);
  await post(admin, 'admin/help', { ...data, content: { ...data.content, faq: ' ' } }).expect(400);
  await post(admin, 'admin/help', { ...data, content: { ...data.content, driverBadge: 'غير مصرح' } }).expect(
    400,
  );
  const responses = await Promise.all([1, 2].map(() => post(admin, 'admin/help', data)));
  expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
  const live = (await request(db.app).get('/api/help').expect(200)).body;
  expect(live).toEqual({ version: page.version + 1, content: data.content });
  expect((await db.pool.query('SELECT * FROM help_revisions')).rowCount).toBe(page.version + 1);
  await expect(db.pool.query('DELETE FROM help_revisions')).rejects.toThrow('immutable publication');
  const schema = (await get(a, 'openapi.json')).body.paths;
  expect(schema['/api/help'].get.security).toEqual([]);
  expect(schema['/api/admin/audit'].get.security.length).toBe(1);
});
it('filters administrative history by current grants and Cairo days even within the same session', async () => {
  await get(a, 'admin/audit').expect(403);
  const reason = 'تدقيق العمليات';
  const page = (await get(a, 'help')).body;
  await post(admin, 'admin/help', { ...page, reason }).expect(400);
  await post(admin, 'admin/help', { ...page, content: { ...page.content, faq: 'اختبار السجل' }, reason }).expect(200);
  const audit = 'admin/audit?period=today&q=' + encodeURIComponent(reason);
  const response = (await get(admin, audit).expect(200)).body;
  expect(response.rows).toHaveLength(1);
  expect(response.rows[0].action).toBe('نشر المساعدة');
  expect(Object.keys(response.rows[0]).sort()).toEqual([
    'action',
    'actor',
    'at',
    'reason',
    'result',
    'target',
  ]);
  await db.pool.query(`INSERT INTO decisions(actor,target,action,reason,created)
 SELECT m.id,c.id,'driver:approved','صفحة '||i,((now() at time zone 'Africa/Cairo')::date-i/21*7) at time zone 'Africa/Cairo'
 FROM accounts m CROSS JOIN (SELECT id FROM accounts WHERE role='customer' LIMIT 1)c CROSS JOIN generate_series(0,21)i WHERE m.role='admin'`);
  const path = 'admin/audit?period=week&q=' + encodeURIComponent('صفحة');
  expect((await get(admin, path)).body.rows).toHaveLength(20);
  expect((await get(admin, path + '&offset=20')).body.rows).toHaveLength(1);
  await db.pool.query("UPDATE accounts SET can_manage_accounts=false WHERE role='admin'");
  try {
    expect((await get(admin, audit).expect(200)).body.rows).toHaveLength(0);
    await post(admin, 'admin/help', { ...(await get(a, 'help')).body, reason: 'ممنوع' }).expect(403);
    await get(admin, 'admin/orders/1/offers').expect(403);
  } finally {
    await db.pool.query("UPDATE accounts SET can_manage_accounts=true WHERE role='admin'");
  }
});
it('restricts the order offer history to operations, including original and revised amounts', async () => {
  const d = await driver(),
    id = await order();
  const first = (await bid(d.client, id).expect(200)).body;
  await bid(d.client, id, { replaceId: first.id, pricePiasters: 11100 }).expect(200);
  const path = 'admin/orders/' + id + '/offers';
  await get(d.client, path).expect(403);
  await get(a, path).expect(403);
  const rows = (await get(admin, path).expect(200)).body;
  expect(rows.map((r: any) => [r.price, r.state])).toEqual([
    [10050, 'replaced'],
    [11100, 'active'],
  ]);
  expect(JSON.stringify(rows)).not.toMatch(/phone|landmark|walletPhone/);
});
it('does not strand an application with an unknown village', async () => {
  const applicant = await register();
  const data = {
    name: 'اختبار',
    village: 'قرية غير مسجلة',
    vehicle: 'مركبة',
    payments: ['cash'],
    services: ['ride'],
  };
  await post(applicant.client, 'driver/apply', data).expect(409);
  expect((await get(applicant.client, 'me')).body.driver).toBeNull();
  await post(applicant.client, 'driver/apply', { ...data, village: 'المعادي' }).expect(200);
});
