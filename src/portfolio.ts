import { migrate } from './migrations.js';
import { waitUntil } from '@vercel/functions';
import { createHash, randomBytes } from 'node:crypto';
import { parseCookie } from 'cookie';
import type { Request, RequestHandler } from 'express';
import { portfolio, raw, production, tour, transaction } from './db.js';
import { seed, tourProof, visitors } from './portfolio-seed.js';
import { Failure, phone, authorized, sessionId, cookie } from './security.js';
import { processDue } from './deadlines.js';

const space = production ? '__Host-wasla-space' : 'wasla_space';
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const restricted = () => new Failure(403, 'tourOnly');
const lobby = 'tour_' + '0'.repeat(32);
export async function initialize() {
  if (!portfolio) throw Error('Portfolio mode required');
  await raw.query(`create table if not exists public.portfolio_tours(
 name text primary key, lease text unique not null, until timestamptz not null);
 create table if not exists public.portfolio_rates(
 bucket text primary key, hits int, until timestamptz not null)`);
  await raw.query('create schema if not exists ' + lobby);
  await tour.run(lobby, seed);
}
export async function resolveSpace(req: Pick<Request, 'headers'>) {
  const token = parseCookie(req.headers.cookie ?? '')[space];
  if (!token) return;
  const active = (
    await raw.query<{ name: string; current_schema_ready: boolean }>(
      `select name,to_regclass(format('%I.public_declines',name)) is not null as current_schema_ready from public.portfolio_tours where lease=$1 and until>now()`,
      [digest(token)],
    )
  ).rows[0];
  // A browser can retain an isolated schema from the previous deployment for up to an hour.
  if (active && !active.current_schema_ready) await tour.run(active.name, () => migrate());
  return active?.name;
}
async function limit(key: string, max: number) {
  const hit = await raw.query(
    `insert into public.portfolio_rates values ($1,1,now()+interval '1 minute')
 on conflict(bucket) do update set hits=case when portfolio_rates.until<=now() then 1 else portfolio_rates.hits+1 end,
 until=case when portfolio_rates.until<=now() then excluded.until else portfolio_rates.until end returning hits`,
    [digest(key)],
  );
  if (hit.rows[0].hits > max) throw new Failure(429, 'slow');
}
// No database message, SQL, user input, schema or cookie in operational logs.
export function logTourError(id: unknown, phase: string, error: unknown) {
  const code = (error as { code?: unknown })?.code;
  console.error(
    JSON.stringify({
      event: 'tourFailure',
      id,
      phase,
      sqlstate: typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : undefined,
      connections: raw.totalCount,
      waiting: raw.waitingCount,
    }),
  );
}

export async function cleanupExpired() {
  if (!portfolio || tour.getStore()) throw Error('Unscoped portfolio cleanup only');
  let removed = 0;
  // DROP CASCADE keeps every object lock until COMMIT. One workspace per transaction.
  for (let i = 0; i < 4; i++) {
    const done = await transaction(async (c) => {
      if (!(await c.query('select pg_try_advisory_xact_lock(723114) as acquired')).rows[0].acquired)
        return false;
      const row = (
        await c.query(`select name from public.portfolio_tours
 where until<now()-interval '2 minutes' order by until limit 1 for update skip locked`)
      ).rows[0];
      if (!row) return false;
      if (!/^tour_[0-9a-f]{32}$/.test(row.name) || row.name === lobby) throw Error('Unexpected namespace');
      await c.query("set local lock_timeout='750ms'");
      await c.query('drop schema if exists ' + row.name + ' cascade');
      await c.query('delete from public.portfolio_tours where name=$1', [row.name]);
      return true;
    });
    if (!done) break;
    removed++;
  }
  await raw.query('delete from public.portfolio_rates where until<now()');
  return removed;
}
async function allocate(token: string, id: unknown) {
  const name = 'tour_' + randomBytes(16).toString('hex');
  const start = Date.now();
  let phase = 'reserve';
  try {
    await transaction(async (c) => {
      await c.query('select pg_advisory_xact_lock(723113)');
      const counts = (
        await c.query(
          'select count(*) filter(where until>now()) active,count(*) total from public.portfolio_tours',
        )
      ).rows[0];
      // Bound storage even if background cleanup is interrupted repeatedly.
      if (Number(counts.active) >= 24 || Number(counts.total) >= 48) throw new Failure(429, 'slow');
      await c.query('create schema ' + name);
      await c.query("insert into public.portfolio_tours values ($1,$2,now()+interval '60 minutes')", [
        name,
        digest(token),
      ]);
    });
    phase = 'migrate';
    await tour.run(name, () =>
      seed(() => {
        phase = 'seed';
      }),
    );
    console.log(JSON.stringify({ event: 'tourReady', id, ms: Date.now() - start }));
    return name;
  } catch (error) {
    if (!(error instanceof Failure && error.status === 429)) logTourError(id, phase, error);
    if (phase !== 'reserve')
      await raw
        .query('update public.portfolio_tours set until=now() where name=$1', [name])
        .catch((e) => logTourError(id, 'expire', e));
    throw error;
  } finally {
    // Vercel keeps the invocation alive after the response. Cleanup failure cannot reject login.
    waitUntil(
      cleanupExpired()
        .then((removed) => {
          if (removed) console.log(JSON.stringify({ event: 'tourCleanup', id, removed }));
        })
        .catch((e) => logTourError(id, 'cleanup', e)),
    );
  }
}
// The tour is a second boundary. Each ordinary handler still authenticates and authorizes its actor.
const writes = [
  /^\/api\/(portfolio\/socket|identity\/inspect|auth\/login|logout|security\/revoke|orders|favorites\/(check|remove))$/,
  /^\/api\/driver\/(availability|return-home|settlements|apply|orders\/\d+\/(offers|decline))$/,
  /^\/api\/orders\/\d+\/(confirm|messages|actions|cancel-pending|publish|rating|favorite|share)$/,
  /^\/api\/(notifications\/\d+\/read|addresses(?:\/[0-9a-f-]{36}(?:\/remove)?)?|violations\/\d+\/appeal|tickets(?:\/\d+\/actions)?)$/,
  /^\/api\/admin\/(coverage|help|trust|decision|discipline|violations(?:\/\d+\/(review|clear))?|tickets\/\d+\/apply)$/,
  /^\/api\/admin\/(collection|finance\/[0-9a-f-]{36}\/corrections|settlements\/\d+\/decision)$/,
];
function demoText(value: unknown) {
  if (typeof value !== 'string' || /@|https?:|www\.|(?:\p{N}[\s().+-]*){6}/iu.test(value))
    throw new Failure(400, 'demoText');
}
export const phrases = ['أنا في الطريق', 'أنتظرك عند ميدان المحطة', 'وصلت، شكرًا لك', 'تمام، شكرًا'];
function sanitize(req: Request) {
  const b = req.body;
  if (!b || typeof b !== 'object') throw restricted();
  if (
    req.path === '/api/admin/decision' &&
    (!['driver', 'change'].includes(b.kind) || b.status === 'suspended')
  )
    throw restricted();
  if (req.path === '/api/admin/violations' && b.permanent) throw restricted();
  if (req.path === '/api/driver/settlements' && (b.proof !== 'demo' || b.reference !== null))
    throw restricted();
  if (req.path === '/api/driver/apply') {
    b.name = 'سائق تجريبي';
    b.vehicle = 'سيارة زرقاء تجريبية';
    delete b.walletPhone;
  }
  if (req.path === '/api/admin/coverage' && b.data) {
    if (b.kind === 'village') demoText(b.data.name);
    if (b.kind === 'village' || b.kind === 'region') demoText(b.data.area);
  }
  if (req.path === '/api/admin/help' && b.content) Object.values(b.content).forEach(demoText);
  if (req.path === '/api/admin/collection') {
    b.destination = 'WASLA-DEMO';
    b.label = 'وسيلة تجريبية فقط';
  }
  if (req.path.startsWith('/api/addresses') && !req.path.endsWith('/remove')) {
    demoText(b.label);
    for (const field of ['village', 'landmark', 'street', 'notes']) if (b[field]) demoText(b[field]);
  }
  if (req.path === '/api/tickets') {
    if (b.images && (!Array.isArray(b.images) || b.images.length)) throw restricted();
    b.details = 'بلاغ تجريبي عن الخدمة';
  }
  if (req.path.startsWith('/api/tickets/')) {
    b.body = 'متابعة تجريبية للشكوى';
    if (b.note) b.note = 'ملاحظة تجريبية';
  }
  if (b.evidence) b.evidence = 'دليل تجريبي';
  if (b.externalRef) demoText(b.externalRef);
  if (req.path !== '/api/tickets' && b.reason) demoText(b.reason);
  if (req.path.endsWith('/messages') && (b.image || !phrases.includes(b.text))) throw restricted();
  if (req.path.startsWith('/api/admin/settlements/') && req.path.endsWith('/decision')) {
    if (b.approved) b.verifiedReference = null;
    else delete b.verifiedReference;
  }
  if (req.path.startsWith('/api/orders/') && req.path.endsWith('/actions')) {
    for (const key of ['reason', 'holder', 'reference']) if (b[key]) b[key] = 'تجربة وصلة';
    if (Array.isArray(b.lines))
      b.lines.forEach((p: { name: string }, i: number) => {
        if (!p || typeof p !== 'object') throw restricted();
        p.name = 'بديل ' + (i + 1);
      });
  }
  if (req.path === '/api/orders' || req.path === '/api/favorites/check') {
    for (const p of [b.pickup, b.destination]) {
      if (!p || typeof p !== 'object') throw restricted();
      for (const field of ['village', 'landmark', 'street', 'notes']) if (p[field]) demoText(p[field]);
    }
    if (b.other) b.other = { name: 'نور عادل', phone: '01000000004' };
    if (b.kind === 'parcel')
      Object.assign(b, {
        recipientName: 'نور عادل',
        recipientPhone: '01000000004',
        parcelDescription: 'طرد تجريبي',
      });
    if (b.kind === 'ride') b.luggage = '';
    if (b.kind === 'shopping') {
      b.shop = 'متجر الربيع';
      if (Array.isArray(b.products))
        b.products.forEach((p: { name: string }, i: number) => {
          if (!p || typeof p !== 'object') throw restricted();
          p.name = 'صنف ' + (i + 1);
        });
    }
  }
}
export const restrict: RequestHandler = async (req, res, next) => {
  if (!portfolio) throw restricted();
  const ip = (production && req.get('x-vercel-forwarded-for')) || req.ip || 'unknown';
  await limit(ip, 360);
  if (req.path === '/api/shared/read' && req.method === 'POST') {
    // This handler only reads the public projection. It never establishes a tour or a session.
    return next();
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    if (req.method !== 'POST' || !writes.some((pattern) => pattern.test(req.path))) throw restricted();
    sanitize(req);
  }
  if (['/api/health', '/api/openapi.json', '/api/health/ready'].includes(req.path))
    return tour.run(lobby, next);
  let name = await resolveSpace(req);
  if (req.path === '/api/coverage' || req.path === '/api/help') return tour.run(name ?? lobby, next);
  if (req.path === '/api/auth/login' && req.method === 'POST') {
    await limit('login:' + ip, 20);
    const number = phone.parse(req.body.phone);
    if (!visitors.some((v) => v.phone === number && v.password === req.body.password) || req.body.factor)
      throw new Failure(401, 'credentials');
    if (!name) {
      await limit('new:' + ip, 4);
      const token = randomBytes(32).toString('hex');
      name = await allocate(token, res.getHeader('X-Request-Id'));
      res.cookie(space, token, {
        httpOnly: true,
        sameSite: 'lax',
        secure: production,
        maxAge: 3600000,
        path: '/',
      });
    }
  }
  if (!name) throw new Failure(401, 'expired');
  if (req.method === 'POST') await limit('writes:' + name, 60);
  await tour.run(name, async () => {
    if (req.path === '/api/driver/settlements' && req.method === 'POST') req.body.proof = await tourProof();
    if (req.path === '/api/notifications' || req.path === '/api/driver/market') await processDue();
    next();
  });
};
export const config = portfolio ? { visitors, phrases } : { visitors: [], phrases: [] };

export function clientConfig(req: Request) {
  if (!portfolio) return config;
  const cookies = parseCookie(req.headers.cookie ?? '');
  return {
    ...config,
    restore: Boolean(cookies[cookie] && cookies[space]),
    socketOrigin: production ? process.env.PORTFOLIO_SOCKET_ORIGIN : undefined,
  };
}
// Transfer session authority only once, never send an HttpOnly cookie to browser JavaScript.
export async function issueSocket(req: Request) {
  await authorized(req, 'customer');
  const ticket = randomBytes(32).toString('hex');
  await raw.query(`CREATE TABLE IF NOT EXISTS public.portfolio_socket(
 token text PRIMARY KEY, workspace text NOT NULL REFERENCES public.portfolio_tours(name) ON DELETE CASCADE,
 sid text NOT NULL, expires timestamptz NOT NULL)`);
  await raw.query('DELETE FROM public.portfolio_socket WHERE expires<=now()');
  await raw.query("INSERT INTO public.portfolio_socket VALUES ($1,$2,$3,now()+interval '30 seconds')", [
    digest(ticket),
    tour.getStore(),
    sessionId(req),
  ]);
  return { ticket };
}
export async function consumeSocket(ticket: unknown) {
  if (!portfolio || typeof ticket !== 'string' || !/^[a-f0-9]{64}$/.test(ticket)) throw restricted();
  const result = await raw.query<{ workspace: string; sid: string }>(
    `DELETE FROM public.portfolio_socket s USING public.portfolio_tours t
 WHERE s.token=$1 AND s.workspace=t.name AND s.expires>now() AND t.until>now() RETURNING s.workspace,s.sid`,
    [digest(ticket)],
  );
  if (!result.rowCount) throw restricted();
  return result.rows[0];
}
