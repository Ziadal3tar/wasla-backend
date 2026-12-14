import { createHash, randomBytes } from 'node:crypto';
import { parseCookie } from 'cookie';
import type { Request, RequestHandler } from 'express';
import { portfolio, raw, production, tour } from './db.js';
import { seed, visitors } from './portfolio-seed.js';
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
  return (
    await raw.query<{ name: string }>(
      'select name from public.portfolio_tours where lease=$1 and until>now()',
      [digest(token)],
    )
  ).rows[0]?.name;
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
async function allocate(token: string) {
  const name = 'tour_' + randomBytes(16).toString('hex');
  const c = await raw.connect();
  try {
    await c.query('begin');
    await c.query('select pg_advisory_xact_lock(723113)');
    const expired = await c.query(
      "delete from public.portfolio_tours where until<now()-interval '2 minutes' returning name",
    );
    for (const row of expired.rows) {
      if (!/^tour_[0-9a-f]{32}$/.test(row.name) || row.name === lobby) throw Error('Unexpected namespace');
      await c.query('drop schema ' + row.name + ' cascade');
    }
    await c.query('delete from public.portfolio_rates where until<now()');
    if ((await c.query('select count(*) from public.portfolio_tours')).rows[0].count >= 24)
      throw new Failure(429, 'slow');
    await c.query('create schema ' + name);
    await c.query("insert into public.portfolio_tours values ($1,$2,now()+interval '60 minutes')", [
      name,
      digest(token),
    ]);
    await c.query('commit');
  } catch (err) {
    await c.query('rollback');
    throw err;
  } finally {
    c.release();
  }
  try {
    await tour.run(name, seed);
  } catch (err) {
    await raw.query('update public.portfolio_tours set until=now() where name=$1', [name]);
    throw err;
  }
  return name;
}
const allowed =
  /^\/api\/(portfolio\/socket|identity\/inspect|auth\/login|logout|orders|favorites\/(check|remove)|driver\/availability|driver\/orders\/\d+\/(offers|decline)|orders\/\d+\/(confirm|messages|actions|cancel-pending|publish|rating|favorite)|notifications\/\d+\/read|admin\/settlements\/\d+\/decision)$/;
export const phrases = ['أنا في الطريق', 'أنتظرك عند ميدان المحطة', 'وصلت، شكرًا لك', 'تمام، شكرًا'];
function sanitize(req: Request) {
  const b = req.body;
  if (!b || typeof b !== 'object') throw restricted();
  if (req.path.endsWith('/messages') && (b.image || !phrases.includes(b.text))) throw restricted();
  if (req.path.endsWith('/decision')) {
    if (b.approved) b.verifiedReference = null;
    else delete b.verifiedReference;
    b.reason = 'قرار تجريبي';
  }
  if (req.path.endsWith('/actions')) {
    for (const key of ['reason', 'holder', 'reference']) if (b[key]) b[key] = 'تجربة وصلة';
    if (Array.isArray(b.lines))
      b.lines.forEach((p: { name: string }, i: number) => (p.name = 'صنف ' + (i + 1)));
  }
  if (req.path === '/api/orders' || req.path === '/api/favorites/check') {
    for (const p of [b.pickup, b.destination]) {
      if (!p || typeof p !== 'object') throw restricted();
      p.landmark = p === b.pickup ? 'ميدان المحطة' : 'حديقة النيل';
      delete p.street;
      delete p.notes;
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
        b.products.forEach((p: { name: string }, i: number) => (p.name = 'صنف ' + (i + 1)));
    }
  }
}
export const restrict: RequestHandler = async (req, res, next) => {
  if (!portfolio) throw restricted();
  const ip = (production && req.get('x-vercel-forwarded-for')) || req.ip || 'unknown';
  await limit(ip, 360);
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    if (req.method !== 'POST' || !allowed.test(req.path)) throw restricted();
    sanitize(req);
  }
  if (['/api/health', '/api/openapi.json', '/api/health/ready', '/api/coverage'].includes(req.path))
    return tour.run(lobby, next);
  let name = await resolveSpace(req);
  if (req.path === '/api/auth/login' && req.method === 'POST') {
    await limit('login:' + ip, 20);
    const number = phone.parse(req.body.phone);
    if (!visitors.some((v) => v.phone === number && v.password === req.body.password) || req.body.factor)
      throw new Failure(401, 'credentials');
    if (!name) {
      await limit('new:' + ip, 4);
      const token = randomBytes(32).toString('hex');
      name = await allocate(token);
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
