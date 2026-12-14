import { beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { sandbox } from './sandbox.js';
let db: Awaited<ReturnType<typeof sandbox>>;
type Agent = ReturnType<typeof request.agent>;
let admin: Agent, a: Agent, b: Agent;
let counter = 0;
const post = (client: Agent, path: string, data: object) =>
  client
    .post('/api/' + path)
    .set('Origin', process.env.ORIGIN!)
    .send(data);
const get = (client: Agent, path: string) => client.get('/api/' + path);
async function register() {
  const client = request.agent(db.app);
  const credentials = {
    phone: '010' + String(++counter).padStart(8, '0'),
    password: crypto.randomUUID(),
  };
  const { body } = await post(client, 'auth/register', credentials).expect(200);
  return { client, credentials, id: body.id as string };
}
const review = (id: string, version: number, status: string) =>
  post(admin, 'admin/decision', { id, version, kind: 'driver', status, reason: 'اختبار' }).expect(200);
const online = (client: Agent, available = true) =>
  post(client, 'driver/availability', { available }).expect(200);
async function driver(services = ['ride', 'parcel', 'shopping'], walletPhone?: string) {
  const d = await register();
  await post(d.client, 'driver/apply', {
    services,
    name: 'سائق',
    village: 'المعادي',
    vehicle: 'سيارة',
    payments: walletPhone ? ['wallet', 'cash'] : ['cash'],
    walletPhone,
    document: true,
  }).expect(200);
  await review(d.id, 1, 'approved');
  await online(d.client);
  return d;
}
beforeAll(async () => {
  db = await sandbox();
  admin = request.agent(db.app);
  await post(admin, 'auth/login', db.admin).expect(200);
  a = (await register()).client;
  b = (await register()).client;
});
afterAll(async () => {
  await db?.close();
});
const pickup = {
  villageId: '10000000-0000-4000-8000-000000000003',
  village: 'المعادي',
  landmark: 'عنوان سري',
};
const destination = {
  villageId: '10000000-0000-4000-8000-000000000004',
  village: 'الدقي',
  landmark: 'عنوان خاص',
};
const common = {
  pickup,
  destination,
  pricePiasters: 10050,
  payment: 'cash',
  scheduledAt: null,
  other: { name: 'مستفيد', phone: '01122233344' },
};
const ride = { ...common, kind: 'ride', passengers: 2, luggage: 'بيانات خاصة' };
async function order(client = a, patch: object = {}, base: object = ride): Promise<number> {
  return (
    await post(client, 'orders', { ...base, ...patch })
      .set('Idempotency-Key', crypto.randomUUID())
      .expect(200)
  ).body.id;
}
const bid = (client: Agent, id: number, changes = {}) =>
  post(client, 'driver/orders/' + id + '/offers', { pricePiasters: 10050, eta: 10, ...changes });
const choose = (client: Agent, id: number, q: { id: string; pricePiasters: number }) =>
  post(client, 'orders/' + id + '/confirm', { offerId: q.id, pricePiasters: q.pricePiasters });
const jobs = async (client: Agent) => (await get(client, 'driver/market').expect(200)).body.jobs;
const contains = async (client: Agent, id: number) =>
  (await jobs(client)).find((j: { orderId: number }) => j.orderId === id);
const rows = async (ids: number[]) =>
  (await db.pool.query('SELECT * FROM orders WHERE id=ANY($1) ORDER BY id', [ids])).rows;
export {
  type Agent,
  db,
  admin,
  a,
  b,
  post,
  get,
  register,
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
};
