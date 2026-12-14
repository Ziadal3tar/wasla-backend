import { sandbox } from './sandbox.js';
import request from 'supertest';
import { writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const db = await sandbox();
try {
  const agent = request.agent(db.app);
  const post = (path: string, data: object) =>
    agent
      .post('/api/' + path)
      .set('Origin', process.env.ORIGIN!)
      .send(data);
  const u = await post('auth/register', { phone: '01055555555', password: crypto.randomUUID() }).expect(200);
  const point = { villageId: '10000000-0000-4000-8000-000000000003', village: 'المعادي', landmark: 'البيت' };
  const o = await post('orders', {
    kind: 'ride',
    pickup: point,
    destination: point,
    passengers: 1,
    luggage: '',
    pricePiasters: 8200,
    payment: 'cash',
    other: null,
    scheduledAt: null,
  })
    .set('Idempotency-Key', crypto.randomUUID())
    .expect(200);
  await db.pool.query(
    "INSERT INTO notifications(recipient_id,order_id,audience,event,source_id,read_at) SELECT $1,$2,'customer','message',i,CASE WHEN i>100 THEN now() END FROM generate_series(1,30000)i",
    [u.body.id, o.body.id],
  );
  await db.pool.query('ANALYZE notifications');
  const { inbox } = await import('../src/communication.js');
  const read = async () => {
    const t = performance.now();
    const data = await inbox(u.body.id);
    assert.equal(data.unread, 100);
    return performance.now() - t;
  };
  await read();
  const start = performance.now();
  const results = (
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        const times = [];
        for (let i = 0; i < 15; i++) times.push(await read());
        return times;
      }),
    )
  )
    .flat()
    .sort((a, b) => a - b);
  const result = {
    rows: 30000,
    workers: 8,
    calls: results.length,
    ms: performance.now() - start,
    p50: results[59],
    p95: results[113],
  };
  console.log('RESULT', JSON.stringify(result));
  writeFileSync(
    '../review/final-audit/recheck.json',
    JSON.stringify(result),
  );
} finally {
  await db.close();
}
