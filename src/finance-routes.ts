import type { Express, Request } from 'express';
import { z } from 'zod';
import { authorized } from './security.js';
import * as f from './finance.js';
import { orderId } from './orders.js';

type Register = (
  path: string,
  summary: string,
  body: z.ZodType | null,
  output: unknown,
  handler: (req: Request) => Promise<unknown>,
  parameters?: unknown[],
) => void;
export function financeRoutes(app: Express, paths: Record<string, unknown>, register: Register) {
  const schema = (s: z.ZodType) => z.toJSONSchema(s);
  const balance = z.object({
    id: z.uuid(),
    name: z.string(),
    phone: z.string(),
    commissions: z.int(),
    paid: z.int(),
    corrections: z.int(),
    debt: z.int(),
    limit: z.int(),
    rides: z.int(),
    parcels: z.int(),
    shopping: z.int(),
  });
  const method = f.methodInput.extend({ id: z.int() }).nullable();
  const settle = z.object({
    id: z.int(),
    driverId: z.uuid(),
    name: z.string(),
    amount: z.int(),
    reference: z.string().nullable(),
    kind: z.enum(['partial', 'full']),
    submittedAt: z.iso.datetime(),
    channel: z.string(),
    destination: z.string(),
    label: z.string(),
    reason: z.string().nullable(),
    actor: z.uuid().nullable(),
    decidedAt: z.iso.datetime().nullable(),
    verifiedReference: z.string().nullable(),
    status: z.enum(['pending', 'approved', 'rejected']),
  });
  const entry = z.object({
    kind: z.enum(['commission', 'payment', 'correction']),
    id: z.int(),
    amount: z.int(),
    service: z.string().nullable(),
    postedAt: z.iso.datetime(),
    actor: z.uuid().nullable(),
    reason: z.string().nullable(),
    commissionId: z.int().nullable(),
    settlementId: z.int().nullable(),
  });
  const page = (s: z.ZodType) => z.object({ rows: z.array(s), more: z.boolean() });
  const statement = schema(z.object({ balance, method, entries: page(entry), settlements: page(settle) }));
  const result = schema(z.object({ id: z.int() }));
  const param = (name: string, type = 'integer') => ({ in: 'query', name, schema: { type } });
  const pagination = [param('page'), param('requests')];
  const path = (type = 'integer') => ({ in: 'path', name: 'id', required: true, schema: { type } });
  const admin = async (req: Request) => (await authorized(req, 'admin', 'can_finance')).id;
  const driver = async (req: Request) => (await authorized(req, 'customer')).id;
  const report = (req: Request, id: string) => {
    const p = z.strictObject({ page: f.page, requests: f.page }).parse(req.query);
    return f.statement(id, p.page, p.requests);
  };
  const driverId = (req: Request) => z.uuid().parse(req.params.id);
  const sid = (req: Request) => orderId.parse(req.params.id);
  register(
    'driver/finance',
    'Own statement in piasters. Entries and requests have independent zero-based pages of 10. Signed entries increase or reduce commission debt.',
    null,
    statement,
    async (req) => report(req, await driver(req)),
    pagination,
  );
  register(
    'driver/settlements',
    'Submit once per attempt UUID. A full amount must match current debt. No posting until approval.',
    f.submission,
    result,
    async (req) => f.requestSettlement(await driver(req), f.submission.parse(req.body)),
  );
  register(
    'admin/finance',
    'Find drivers by phone, name or UUID. All amounts are piasters.',
    null,
    schema(page(balance).extend({ method })),
    async (req) => {
      await admin(req);
      return f.listDrivers(f.search.parse(req.query));
    },
    [param('page'), param('q', 'string')],
  );
  register(
    'admin/finance/:id',
    'Admin driver statement. Same calculation as driver view.',
    null,
    statement,
    async (req) => {
      await admin(req);
      return report(req, driverId(req));
    },
    [path('string'), ...pagination],
  );
  register(
    'admin/finance/:id/corrections',
    'Append signed piasters linked to an original commission order or approved settlement. Same attempt replays.',
    f.correction,
    result,
    async (req) => f.correct(await admin(req), driverId(req), f.correction.parse(req.body)),
    [path('string')],
  );
  register(
    'admin/collection',
    'Publish a new collection destination. Existing settlements retain their original instructions.',
    f.methodInput,
    result,
    async (req) => f.method(await admin(req), f.methodInput.parse(req.body)),
  );
  register(
    'admin/settlements',
    'Review queue. Search driver, exact settlement number or status.',
    null,
    schema(page(settle)),
    async (req) => {
      await admin(req);
      return f.listSettlements(f.search.parse(req.query));
    },
    [param('page'), param('q', 'string'), param('number'), param('status', 'string')],
  );
  register(
    'admin/settlements/:id',
    'Settlement and current driver balance.',
    null,
    schema(z.object({ settlement: settle, balance })),
    async (req) => {
      await admin(req);
      return f.detail(sid(req));
    },
    [path()],
  );
  register(
    'admin/settlements/:id/decision',
    'Check external receipt and reference independently. Identical retries replay. 409 exceedsDebt or duplicateTransfer leaves request pending. Without an identifier duplicate detection is manual.',
    f.decision,
    result,
    async (req) => f.review(await admin(req), sid(req), f.decision.parse(req.body)),
    [path()],
  );
  const url = '/api/settlements/{id}/proof';
  paths[url] = {
    get: {
      summary: 'Private proof, owner or finance administrator only. No caching.',
      security: [{ session: [] }],
      parameters: [path()],
      responses: {
        200: {
          description: 'Decoded and re-encoded image',
          content: { 'image/jpeg': { schema: { type: 'string', format: 'binary' } } },
        },
        401: { description: 'Session required' },
        403: { description: 'Missing finance permission' },
        404: { description: 'Not visible' },
      },
    },
  };
  app.get('/api/settlements/:id/proof', async (req, res) => {
    const actor = await authorized(req);
    if (actor.role === 'admin') await admin(req);
    res.type('image/jpeg').send(await f.proof(sid(req), actor));
  });
}
