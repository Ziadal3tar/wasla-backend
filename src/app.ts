import { devices, revoke, verifyPhone } from './access.js';
import { villageKey } from './coverage.js';
import { dashboardRoutes } from './dashboard.js';
import { orderRoutes } from './order-routes.js';
import express, { type Request, type Response, type ErrorRequestHandler } from 'express';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { restrict, clientConfig, issueSocket, logTourError } from './portfolio.js';
import { env, pool, transaction, portfolio } from './db.js';
import { application, decision, decide } from './reviews.js';
import {
  phone,
  name,
  password,
  hash,
  Failure,
  login,
  authorized,
  start,
  setSession,
  sessionId,
  view,
  cookie,
} from './security.js';

import { generateRecovery, recoveryInput, reset, rotate } from './recovery.js';

export function createApp() {
  const app = express();
  if (env.NODE_ENV === 'production')
    app.set(
      'trust proxy',
      portfolio && process.env.VERCEL === '1' ? 1 : process.env.PROXY_CIDR || 'loopback',
    );
  app.use(helmet());
  let requests = 0,
    failures = 0,
    totalMs = 0;
  app.use((req, res, next) => {
    const id = crypto.randomUUID(),
      time = Date.now();
    res.set({ 'Cache-Control': 'no-store', 'X-Request-Id': id });
    res.on('finish', () => {
      requests++;
      totalMs += Date.now() - time;
      if (res.statusCode >= 500) failures++;
    });
    res.on('finish', () =>
      console.log(
        JSON.stringify({
          id,
          route: req.route?.path,
          method: req.method,
          status: res.statusCode,
          ms: Date.now() - time,
        }),
      ),
    );
    if (
      !['GET', 'HEAD'].includes(req.method) &&
      (req.get('origin') !== env.ORIGIN || !req.is('application/json'))
    )
      return next(new Failure(403, 'origin'));
    next();
  });
  app.get('/api/portfolio', (req, res) => res.json(clientConfig(req)));
  if (portfolio) app.use(express.json({ limit: '24kb' }), restrict);
  app.post(
    '/api/driver/settlements',
    async (req, res, next) => {
      const actor = await authorized(req, 'customer');
      if (!actor.driver || !['approved', 'suspended'].includes(actor.driver.status ?? ''))
        throw new Failure(403, 'forbidden');
      next();
    },
    express.json({ limit: '3mb' }),
  );
  app.post(
    '/api/orders/:id/messages',
    async (req, res, next) => {
      await authorized(req, 'customer');
      next();
    },
    express.json({ limit: '3mb' }),
  );
  app.post(
    '/api/tickets',
    async (req, res, next) => {
      await authorized(req, 'customer');
      next();
    },
    express.json({ limit: '6mb' }),
  );
  app.post(
    '/api/identity',
    async (req, res, next) => {
      await authorized(req, 'customer');
      next();
    },
    express.json({ limit: '3mb' }),
  );
  app.use(express.json({ limit: '64kb' }));
  const limit = (limit: number, windowMs: number) =>
    rateLimit({ limit, windowMs, standardHeaders: true, legacyHeaders: false, message: { error: 'slow' } });
  app.post(
    '/api/auth/login',
    rateLimit({
      windowMs: 900000,
      limit: 8,
      skipSuccessfulRequests: true,
      keyGenerator: (req) => phone.safeParse(req.body?.phone).data ?? 'invalid',
      message: { error: 'slow' },
    }),
  );
  app.post(
    '/api/security/phone',
    limit(8, 900000),
    rateLimit({ windowMs: 900000, limit: 3, skip: (req) => !!req.body?.code, message: { error: 'slow' } }),
  );
  app.post('/api/push/device', limit(30, 60000));
  app.post('/api/identity', limit(20, 900000));
  app.use(['/api/auth/reset', '/api/recovery-code'], limit(10, 900000));
  app.use(
    '/api/auth/reset',
    rateLimit({
      limit: 5,
      windowMs: 900000,
      skipSuccessfulRequests: true,
      standardHeaders: true,
      legacyHeaders: false,
      keyGenerator: (req) => phone.safeParse(req.body?.phone).data ?? 'invalid',
      message: { error: 'slow' },
    }),
  );
  if (!portfolio) app.use('/api/auth', limit(40, 900000));
  const paths: Record<string, unknown> = {
    '/api/portfolio': {
      get: {
        summary: 'Public synthetic roles and quick replies. Empty outside isolated portfolio.',
        responses: { 200: { description: 'Portfolio configuration' } },
      },
    },
  };
  function route<T extends z.ZodType>(
    path: string,
    body: T | null,
    handler: (req: Request, res: Response, data: z.output<T>) => Promise<unknown>,
    summary: string,
  ) {
    const method = body ? 'post' : 'get';
    const url = '/api/' + path;
    const isPublic = path.startsWith('auth/') || path.startsWith('health');
    const member = {
      type: 'object',
      required: [
        'id',
        'phone',
        'role',
        'version',
        'verification',
        'name',
        'suspended',
        'driver',
        'phoneVerified',
      ],
      properties: {
        id: { type: 'string', format: 'uuid' },
        phone: { type: 'string' },
        phoneVerified: {
          type: 'boolean',
          description: 'Phone ownership, independent of identity review and driving access',
        },
        role: { enum: ['customer', 'admin'] },
        permissions: {
          type: 'object',
          description: 'Admin session capabilities only',
          properties: {
            identity: { type: 'boolean' },
            review: { type: 'boolean' },
            operations: { type: 'boolean' },
            finance: { type: 'boolean' },
          },
        },
        version: { type: 'integer' },
        name: { type: 'string' },
        verification: {
          enum: ['unverified', 'pending', 'rejected', 'verified'],
          description:
            'Effective identity, independent of phone, license and driving. Expired or revoked without replacement is unverified.',
        },
        suspended: { type: 'boolean' },
        driver: { type: ['object', 'null'] },
      },
    };
    const recovery = {
      type: 'object',
      required: ['recoveryCode'],
      properties: {
        recoveryCode: {
          type: 'string',
          readOnly: true,
          description: 'Shown once. Store privately. Replaces any previous recovery code.',
        },
      },
    };
    const response =
      path === 'security/metrics'
        ? { type: 'object', additionalProperties: { type: 'integer' } }
        : path === 'security/devices'
          ? {
              type: 'object',
              properties: {
                rows: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      id: { type: 'string' },
                      device: { type: ['string', 'null'] },
                      issued: { type: ['string', 'null'] },
                      expires: { type: 'string' },
                      current: { type: 'boolean' },
                    },
                  },
                },
                phoneEnabled: { type: 'boolean' },
                verified: { type: 'boolean' },
              },
            }
          : path.startsWith('security/')
            ? { type: 'object', properties: { ok: { type: 'boolean' } } }
            : path === 'auth/register'
              ? { allOf: [member, recovery] }
              : path === 'auth/reset' || path === 'recovery-code'
                ? recovery
                : path === 'admin/accounts'
                  ? { type: 'array', items: member }
                  : path === 'driver/me'
                    ? { type: 'object' }
                    : (isPublic && path !== 'auth/register' && path !== 'auth/login') || path === 'logout'
                      ? { type: 'object', properties: { ok: { type: 'boolean' } } }
                      : member;
    paths[url] = {
      [method]: {
        summary,
        security: isPublic ? [] : [{ session: [] }],
        ...(body
          ? {
              requestBody: {
                required: true,
                content: { 'application/json': { schema: z.toJSONSchema(body, { io: 'input' }) } },
              },
            }
          : {}),
        responses: {
          200: { description: 'Success', content: { 'application/json': { schema: response } } },
          default: {
            description: 'Error',
            content: {
              'application/json': { schema: { type: 'object', properties: { error: { type: 'string' } } } },
            },
          },
        },
      },
    };
    app[method](url, async (req, res) => {
      const data = body?.parse(req.body);
      res.json(await handler(req, res, data!));
    });
  }
  route(
    'security/devices',
    null,
    devices,
    'Current account sessions only. Public device IDs never authorize requests.',
  );
  route(
    'security/revoke',
    z.strictObject({ id: z.uuid().optional() }),
    (req, _, d) => revoke(req, d.id),
    'Revoke one other session or all others when id absent. Push subscriptions cascade.',
  );
  route(
    'security/phone',
    z.strictObject({
      code: z
        .string()
        .regex(/^\d{4,8}$/)
        .optional(),
    }),
    (req, _, d) => verifyPhone(req, d.code),
    'Send or verify with configured HTTPS provider. 503 when disabled.',
  );
  route(
    'security/metrics',
    null,
    async (req) => {
      await authorized(req, 'admin', 'can_manage_accounts');
      return { requests, failures, totalMs, waiting: pool.waitingCount, connections: pool.totalCount };
    },
    'Operations only. Process-local HTTP counters and pool saturation.',
  );
  if (portfolio)
    route(
      'portfolio/socket',
      z.strictObject({}),
      (req) => issueSocket(req),
      'Single-use Socket.IO handshake ticket for the active customer session. Expires in 30 seconds.',
    );
  route('health', null, async () => ({ ok: true }), 'Liveness');
  route(
    'health/ready',
    null,
    async () => {
      await pool.query(
        'SELECT accounts.id,phone_verified,recovery_hash,mfa_key,device_id FROM accounts,orders,service_config,sessions LIMIT 0',
      );
      return { ok: true };
    },
    'Database readiness',
  );
  const credentials = {
    phone: phone.describe('Egyptian mobile, local or international format'),
    password: password.meta({ writeOnly: true, format: 'password' }),
  };
  route(
    'auth/register',
    z.strictObject({ ...credentials, name: name.optional().default('عميل وصلة') }),
    async (req, res, d) => {
      const secret = await hash(d.password);
      const recovery = generateRecovery();
      const result = await transaction(async (c) => {
        const inserted = await c.query(
          'INSERT INTO accounts(phone,name,password_hash,recovery_hash) VALUES($1,$2,$3,$4) ON CONFLICT(phone) DO NOTHING RETURNING id',
          [d.phone, d.name, secret, recovery.digest],
        );
        if (!inserted.rowCount) throw new Failure(409, 'duplicate');
        return start(c, inserted.rows[0].id, sessionId(req), undefined, undefined, req.get('user-agent'));
      });
      setSession(res, result.token);
      return { ...result.user, recoveryCode: recovery.code };
    },
    'Create unverified customer, sign in immediately and issue recovery code',
  );
  route(
    'auth/login',
    z.strictObject({
      ...credentials,
      factor: z
        .string()
        .regex(/^\d{6}$/)
        .meta({ writeOnly: true })
        .optional(),
    }),
    async (req, res, d) => {
      const user = await login(d.phone, d.password);
      const result = await transaction((c) =>
        start(c, user.id, sessionId(req), user.password_hash, d.factor, req.get('user-agent')),
      );
      setSession(res, result.token);
      return result.user;
    },
    'Sign in by phone. Enrolled admins require a single-use TOTP. Mandatory for production admins.',
  );
  route(
    'auth/reset',
    z.strictObject({
      ...credentials,
      code: recoveryInput.meta({
        writeOnly: true,
        description: '32 hexadecimal characters, optional grouping hyphens',
      }),
    }),
    async (_, __, d) => reset(d.phone, d.code, d.password),
    'Customer or driver only. Rotate code, change password and revoke all sessions. Five failed attempts per phone in 15 minutes.',
  );
  route(
    'recovery-code',
    z.strictObject({ password: credentials.password }),
    async (req, _, d) => rotate((await authorized(req, 'customer')).id, sessionId(req), d.password),
    'Issue or replace recovery code after verifying current password in a customer session',
  );
  route(
    'logout',
    z.strictObject({}),
    async (req, res) => {
      await pool.query(
        "WITH gone AS (DELETE FROM sessions WHERE digest=$1 RETURNING account_id) INSERT INTO access_events(account_id,action) SELECT account_id,'logout' FROM gone",
        [sessionId(req)],
      );
      setSession(res);
      return { ok: true };
    },
    'Revoke this session',
  );
  route('me', null, async (req) => authorized(req), 'Current account');
  route(
    'driver/me',
    null,
    async (req) => {
      const user = await authorized(req, 'customer');
      if (user.driver?.status !== 'approved') throw new Failure(403, 'forbidden');
      return user.driver;
    },
    'Approved driver access',
  );
  async function update(accountId: string, sql: string, value: unknown) {
    const result = await pool.query(sql, [accountId, value]);
    if (!result.rowCount) throw new Failure(409, 'stale');
    return view(result.rows[0]);
  }
  route(
    'name',
    z.strictObject({ name }),
    async (req, _, d) =>
      update(
        (await authorized(req, 'customer')).id,
        'UPDATE accounts SET name=$2,version=version+1 WHERE id=$1 AND NOT suspended RETURNING *,identity_status(id) AS effective',
        d.name,
      ),
    'Rename account',
  );

  route(
    'driver/apply',
    application,
    async (req, _, d) => {
      const user = await authorized(req, 'customer');
      const village = (
        await pool.query(
          'SELECT v.name FROM villages v JOIN regions r ON v.area=r.name WHERE v.name_key=$1 AND v.enabled AND r.enabled',
          [villageKey(d.village)],
        )
      ).rows[0];
      if (!village) throw new Failure(409, 'village');
      return update(
        user.id,
        `UPDATE accounts SET
 profile=CASE WHEN driver_status='approved' THEN profile ELSE $2::jsonb END,
 change_request=CASE WHEN driver_status='approved' THEN jsonb_build_object('status','pending','data',$2::jsonb,'time',floor(extract(epoch from now())*1000)) END,
 review_note=CASE WHEN driver_status='approved' THEN review_note END,
 driver_status=CASE WHEN driver_status='approved' THEN 'approved' ELSE 'waiting' END,version=version+1
 WHERE id=$1 AND NOT suspended AND (driver_status IS NULL OR driver_status IN ('rejected','needs-info')
 OR (driver_status='approved' AND change_request->>'status' IS DISTINCT FROM 'pending')) RETURNING *, identity_status(id) AS effective`,
        { ...d, village: village.name },
      );
    },
    'Apply in an enabled village or submit changes for review. Legacy document flag ignored. License is optional via /identity after application.',
  );
  route(
    'admin/accounts',
    null,
    async (req) => {
      await authorized(req, 'admin', 'can_manage_accounts');
      const offset = z.coerce.number().int().min(0).default(0).parse(req.query.offset);
      return (
        await pool.query(
          "SELECT *,identity_status(id) AS effective FROM accounts WHERE role='customer' ORDER BY id LIMIT 50 OFFSET $1",
          [offset],
        )
      ).rows.map(view);
    },
    'List 50 customers from optional offset',
  );
  route(
    'admin/decision',
    decision,
    async (req, _, d) => decide((await authorized(req, 'admin', 'can_manage_accounts')).id, d),
    'Review a versioned account',
  );
  route(
    'driver/availability',
    z.strictObject({ available: z.boolean() }),
    async (req, _, d) => {
      const user = await authorized(req, 'customer');
      const row = (
        await pool.query(
          "UPDATE accounts SET available=$2 WHERE id=$1 AND NOT suspended AND driver_status='approved' RETURNING *,identity_status(id) AS effective",
          [user.id, d.available],
        )
      ).rows[0];
      if (!row) throw new Failure(403, 'forbidden');
      return view(row);
    },
    'Approved drivers only. Does not change the reception village.',
  );
  orderRoutes(app, paths);
  dashboardRoutes(app, paths);
  app.get('/api/openapi.json', (_, res) =>
    res.json({
      openapi: '3.1.0',
      info: { title: 'Wasla', version: '19.0.0' },
      components: { securitySchemes: { session: { type: 'apiKey', in: 'cookie', name: cookie } } },
      paths,
    }),
  );
  app.use((_, res) => {
    res.status(404).json({ error: 'missing' });
  });
  const errors: ErrorRequestHandler = (err, req, res, next) => {
    const failure =
      err instanceof Failure
        ? err
        : err instanceof z.ZodError || err.type === 'entity.parse.failed' || err.type === 'entity.too.large'
          ? new Failure(400, 'input')
          : new Failure(503, 'unavailable');
    if (failure.status >= 500)
      if (portfolio) logTourError(res.getHeader('X-Request-Id'), 'request', err);
      else console.error({ id: res.getHeader('X-Request-Id'), error: err.constructor.name });
    res.status(failure.status).json({ error: failure.code });
  };
  app.use(errors);
  return app;
}
