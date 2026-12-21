import { randomUUID as uuid, randomBytes, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import sharp from 'sharp';
import type { Request } from 'express';
import { hash, cookie } from './security.js';
import { pool, tour, portfolio } from './db.js';
import { migrate, migrateFreshTour } from './migrations.js';
import { createOrder, orderInput } from './orders.js';
import { submit, confirm, cancelPending } from './offers.js';
import { execute, command } from './execution.js';
import { feedback } from './feedback.js';
import { saveAddress } from './addresses.js';
import { send } from './communication.js';
import * as finance from './finance.js';
import * as identity from './identity.js';
import * as tickets from './tickets.js';
import * as discipline from './discipline.js';

export const visitors = ['customer', 'driver', 'admin'].map((role, i) => ({
  role,
  phone: '0100000000' + (i + 1),
  password: 'WaslaTour' + (i + 1),
}));
// Only the public fixture accounts reuse their Argon2 hashes within a warm process.
let demoHashes: Promise<string[]> | undefined;
export async function tourProof() {
  return (
    await sharp(
      Buffer.from(
        '<svg width="480" height="220"><rect width="480" height="220" fill="#def7ed"/><text x="40" y="115" font-size="32">WASLA DEMO ONLY</text></svg>',
      ),
    )
      .png()
      .toBuffer()
  ).toString('base64');
}

export async function seed(afterFreshMigration?: () => void) {
  if (!portfolio || !tour.getStore()) throw Error('Tour only');
  if (afterFreshMigration) {
    await migrateFreshTour();
    afterFreshMigration();
  } else await migrate();
  if ((await pool.query('select 1 from accounts limit 1')).rowCount) return;
  await pool.query((await readFile('development.sql', 'utf8')).replace(/^(BEGIN|COMMIT);/gm, ''));
  const villageId = '10000000-0000-4000-8000-000000000003',
    village = 'المعادي';
  const ids: string[] = [];
  const hashes = await (demoHashes ??= Promise.all(visitors.map((v) => hash(v.password))).catch((e) => {
    demoHashes = undefined;
    throw e;
  }));
  for (const [i, name] of [
    'سلمى عادل',
    'عمر نبيل',
    'إدارة وصلة',
    'نور عادل',
    'مروان كامل',
    'ياسمين فؤاد',
  ].entries()) {
    const driver = i === 1 || i === 4 || i === 5;
    const profile = driver
      ? {
          name,
          vehicle: 'سيارة زرقاء تجريبية',
          village,
          payments: ['cash', 'wallet'],
          services: ['ride', 'parcel', 'shopping'],
        }
      : null;
    ids.push(
      (
        await pool.query(
          `INSERT INTO accounts(phone,name,password_hash,role,can_review,can_identity,driver_status,profile,available,home_village)
 VALUES($1,$2,$3,$4,$5,false,$6,$7,$8,$9) RETURNING id`,
          [
            '0100000000' + (i + 1),
            name,
            hashes[i] ?? (await hash(uuid())),
            i === 2 ? 'admin' : 'customer',
            i === 2,
            driver ? (i === 5 ? 'waiting' : 'approved') : null,
            profile,
            driver && i !== 5,
            driver ? villageId : null,
          ],
        )
      ).rows[0].id,
    );
  }
  const [owner, driver, admin, second, other] = ids;
  const pickup = { villageId, village, landmark: 'ميدان المحطة' },
    destination = { ...pickup, landmark: 'حديقة النيل' };
  await saveAddress(owner, {
    villageId,
    landmark: pickup.landmark,
    street: 'شارع الربيع',
    notes: '',
    label: 'البيت',
  });
  const base = { pickup, destination, scheduledAt: null, other: null, payment: 'cash', pricePiasters: 7500 };
  const ride = { ...base, kind: 'ride', passengers: 2, luggage: '' };
  async function order(data: object, user = owner) {
    return (await createOrder(user, uuid(), orderInput.parse(data))).id;
  }
  async function offer(id: number, d = driver) {
    return submit(d, id, { scope: 'public', pricePiasters: 7000, eta: 8 });
  }
  async function assign(id: number, d = driver, u = owner) {
    const q = await offer(id, d);
    await confirm(u, id, { offerId: q.id, pricePiasters: q.pricePiasters });
  }
  const token = randomBytes(32).toString('hex'),
    digest = createHash('sha256').update(token).digest('hex');
  await pool.query('INSERT INTO sessions(digest,account_id) VALUES($1,$2)', [digest, owner]);
  const trip = await order(ride);
  await assign(trip);
  await send(digest, trip, { attempt: uuid(), text: 'أنتظرك عند ميدان المحطة' });
  for (const [version, action] of ['arrive', 'start', 'complete'].entries())
    await execute({ id: driver, role: 'customer' }, trip, command.parse({ version, action }));
  await feedback(owner, trip, { score: 5 });
  await feedback(owner, trip, { saved: true });
  const proof = await tourProof();
  await identity.submit({ headers: { cookie: cookie + '=' + token } } as Request, {
    kind: 'identity',
    attempt: uuid(),
    previous: null,
    data: proof,
  });
  await pool.query('delete from sessions where digest=$1', [digest]);
  for (const approved of [true, false]) {
    const s = await finance.requestSettlement(driver, {
      amount: 500,
      methodId: 1,
      kind: 'partial',
      reference: null,
      attempt: uuid(),
      proof,
    });
    if (approved)
      await finance.review(admin, s.id, {
        approved: true,
        confirmed: true,
        verifiedReference: null,
        reason: 'اعتماد تجريبي',
      });
  }
  await tickets.create(owner, {
    orderId: trip,
    attempt: uuid(),
    reason: 'service',
    details: 'مراجعة تجريبية لموعد الوصول',
    images: [],
  });
  const incident = await discipline.record(
    admin,
    discipline.issue.parse({
      attempt: uuid(),
      policyVersion: (await discipline.policy(admin)).version,
      scope: 'driver',
      category: 'delay',
      outcome: 'proven',
      orderId: trip,
      reason: 'تأخير تجريبي',
      evidence: 'سجل الوصول التجريبي',
    }),
  );
  await discipline.appeal(driver, incident.id, 'ظرف مروري تجريبي');
  await cancelPending(owner, await order(ride));
  await assign(
    await order({
      ...ride,
      scheduledAt: new Date(Date.now() + 172800000).toISOString().slice(0, 10) + 'T12:00',
    }),
  );
  await assign(await order(ride, second), other, second);
  await offer(await order(ride));
  await order({
    ...base,
    kind: 'parcel',
    parcelDescription: 'طرد كتب',
    recipientName: 'نور عادل',
    recipientPhone: '01000000004',
    payer: 'sender',
  });
  await order({
    ...base,
    kind: 'shopping',
    products: [{ name: 'حليب', quantity: 2 }],
    shop: 'متجر الربيع',
    alternatives: 'ask',
    funding: 'driver',
    budgetPiasters: 15000,
  });
}
