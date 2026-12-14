import type { Express, Request } from 'express';
import { z } from 'zod';
import * as tickets from './tickets.js';
import { inspect, ownFile, auditQuery, purpose } from './ticket-access.js';
import { authorized, sessionId } from './security.js';
import { orderId } from './orders.js';
export type Register = (
  path: string,
  summary: string,
  body: z.ZodType | null,
  output: unknown,
  handler: (req: Request) => Promise<unknown>,
  parameters?: unknown[],
) => void;
export function ticketRoutes(app: Express, paths: Record<string, unknown>, register: Register) {
  const schema = (s: z.ZodType) => z.toJSONSchema(s, { io: 'input' });
  const param = (name: string) => ({
    in: 'path',
    name,
    required: true,
    schema: { type: 'integer', minimum: 1 },
  });
  const id = (req: Request) => orderId.parse(req.params.id);
  const result = schema(z.object({ id: z.int() }));
  const admin = async (req: Request) => (await authorized(req, 'admin', 'can_review')).id;
  const ticket = z.object({
    id: z.int(),
    orderId: z.int(),
    version: z.int(),
    status: z.enum(['open', 'waiting', 'decided', 'appealed', 'final']),
    reason: z.string(),
    urgent: z.boolean(),
    updatedAt: z.iso.datetime(),
    createdAt: z.iso.datetime(),
    appealUntil: z.iso.datetime().nullable(),
    mine: z.boolean(),
    driver: z.boolean(),
    canAppeal: z.boolean(),
    settled: z.boolean(),
    custody: z.boolean().nullable(),
    sourceVersion: z.int().nullable(),
  });
  const entry = z.object({ kind: z.string(), at: z.iso.datetime(), body: z.string() });
  const detail = ticket.extend({
    custodyAction: z
      .object({ version: z.int(), action: z.enum(['resume', 'handover']), at: z.iso.datetime() })
      .optional(),
    history: z.array(
      entry.extend({
        id: z.int(),
        violationId: z.int().nullable(),
        plan: z.record(z.string(), z.unknown()).nullable(),
        appliedAt: z.iso.datetime().nullable(),
        correctionId: z.int().nullable(),
        accountDecisionId: z.string().nullable(),
      }),
    ),
    details: z.string().optional(),
    files: z.array(z.int()).optional(),
    audit: z
      .array(
        z.object({
          actor: z.uuid(),
          resource: z.string(),
          resourceId: z.int().nullable(),
          purpose,
          at: z.iso.datetime(),
        }),
      )
      .optional(),
  });
  const apply = z.strictObject({ decisionId: z.int().positive() });
  register(
    'tickets',
    'Assigned participants only. Up to two private images. Replay the same attempt UUID. Incident priority only during service.',
    tickets.filing,
    result,
    async (req) => tickets.create((await authorized(req, 'customer')).id, tickets.filing.parse(req.body)),
  );
  register(
    'tickets',
    'Own cases or decisions affecting me. Reviewers see a priority queue, no private text.',
    null,
    schema(z.array(ticket)),
    async (req) => tickets.list(await authorized(req)),
  );
  register(
    'tickets/:id',
    'Own details, or shared decisions only. Reviewer sees audit and decision history. Private review requires the case-specific routes.',
    null,
    schema(detail),
    async (req) => (await tickets.list(await authorized(req), id(req)))[0],
    [param('id')],
  );
  register(
    'tickets/:id/actions',
    'Versioned idempotent commands. Reporter replies, each affected party appeals the initial decision once before its saved deadline, even after the other party. Effects wait for both appeals to be reviewed or the deadline with no pending appeal. Reviewer asks or decides. Public decision body is separate from internal note. Reduce amount in piasters.',
    tickets.command,
    result,
    async (req) => tickets.act(await authorized(req), id(req), tickets.command.parse(req.body)),
    [param('id')],
  );
  register(
    'admin/tickets/:id/apply',
    'Execute only the latest binding decision once, with separate finance or account permission. Never releases custody.',
    apply,
    result,
    async (req) => tickets.apply(await admin(req), id(req), apply.parse(req.body).decisionId),
    [param('id')],
  );
  const binary = { 'image/jpeg': { schema: { type: 'string', format: 'binary' } } };
  function document(path: string, summary: string, parameters: unknown[], output?: z.ZodType) {
    paths[path] = {
      get: {
        summary,
        security: [{ session: [] }],
        parameters,
        responses: {
          200: {
            description: 'Private, no store',
            content: output ? { 'application/json': { schema: schema(output) } } : binary,
          },
          403: { description: 'Missing grant' },
          404: { description: 'Not visible, closed or stale case' },
          503: { description: 'Unavailable including failed audit commit' },
        },
      },
    };
  }
  document('/api/tickets/{id}/evidence/{file}', 'Reporter only.', [param('id'), param('file')]);
  app.get('/api/tickets/:id/evidence/:file', async (req, res) => {
    const actor = await authorized(req, 'customer');
    res.type('image/jpeg').send(await ownFile(actor.id, id(req), orderId.parse(req.params.file)));
  });
  const record = z.object({
    details: z.string(),
    history: z.array(
      entry.extend({ note: z.string().nullable(), author: z.enum(['driver', 'customer', 'admin']) }),
    ),
    files: z.array(z.int()),
  });
  const page = z.object({
    rows: z.array(
      z.object({
        id: z.int(),
        sender: z.enum(['customer', 'driver']),
        text: z.string(),
        attachment: z.string().nullable(),
        createdAt: z.iso.datetime(),
      }),
    ),
    more: z.boolean(),
  });
  for (const resource of ['record', 'messages', 'image', 'evidence'] as const) {
    const file = resource === 'image' || resource === 'evidence';
    const path = '/api/admin/tickets/:id/orders/:order/' + resource + (file ? '/:file' : '');
    document(
      path.replace(/:(\w+)/g, '{$1}'),
      'Active matching case and current review grant required on every read. Audit must commit first.',
      [
        param('id'),
        param('order'),
        ...(file ? [param('file')] : []),
        { in: 'query', name: 'purpose', required: true, schema: schema(purpose) },
        { in: 'query', name: 'version', required: true, schema: { type: 'integer', minimum: 0 } },
        ...(resource === 'messages' ? [{ in: 'query', name: 'before', schema: { type: 'integer' } }] : []),
      ],
      file ? undefined : resource === 'record' ? record : page,
    );
    app.get(path, async (req, res) => {
      const { before, ...query } = req.query;
      const item = file
        ? orderId.parse(req.params.file)
        : resource === 'messages'
          ? orderId.optional().parse(before)
          : undefined;
      const data = await inspect(
        await admin(req),
        sessionId(req),
        id(req),
        orderId.parse(req.params.order),
        resource,
        auditQuery.parse(query),
        item,
      );
      if (file) res.type('image/jpeg').send(data);
      else res.json(data);
    });
  }
}
