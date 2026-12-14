import type { Request } from 'express';
import { z } from 'zod';
import * as d from './discipline.js';
import { orderId } from './orders.js';
import { authorized } from './security.js';
import type { Register } from './ticket-routes.js';
export function disciplineRoutes(register: Register) {
  const schema = (s: z.ZodType) => z.toJSONSchema(s, { io: 'input' });
  const result = schema(z.object({ id: z.int() }));
  const admin = async (req: Request) => (await authorized(req, 'admin', 'can_review')).id;
  const person = async (req: Request) => (await authorized(req, 'customer')).id;
  const id = (req: Request) => orderId.parse(req.params.id);
  const param = [{ in: 'path', name: 'id', required: true, schema: { type: 'integer', minimum: 1 } }];
  const date = z.iso.datetime();
  const row = z.object({
    id: z.int(),
    orderId: z.int().nullable(),
    scope: z.enum(['driver', 'orders']),
    category: z.string(),
    outcome: z.enum(['proven', 'excused', 'unproven']),
    occurrence: z.int(),
    policyVersion: z.int(),
    sanction: z.enum(['none', 'notice', 'warning', 'temporary', 'permanent']),
    reason: z.string(),
    startsAt: date,
    endsAt: date.nullable(),
    appealUntil: date,
    canAppeal: z.boolean(),
    active: z.boolean(),
    paused: z.boolean(),
    appeal: z.string().nullable(),
    appealedAt: date.nullable(),
    review: z.enum(['uphold', 'lift', 'warn']).nullable(),
    result: z.string().nullable(),
    reviewedAt: date.nullable(),
  });
  const audit = row.extend({
    name: z.string(),
    target: z.uuid(),
    actor: z.uuid(),
    reviewer: z.uuid().nullable(),
    evidence: z.string(),
    ticketId: z.int().nullable(),
    decisionId: z.int().nullable(),
    facts: z.record(z.string(), z.unknown()),
    reference: z.string().nullable(),
    clearance: z.string().nullable(),
    safetyReviewer: z.uuid().nullable(),
    clearedAt: date.nullable(),
    policy: z.record(z.string(), z.int()),
  });
  register(
    'violations',
    'Own findings only. Active blocks are evaluated at read time. No internal evidence.',
    null,
    schema(z.array(row)),
    async (req) => d.list(await person(req), false),
  );
  register(
    'violations/:id/appeal',
    'One per adverse decision and target before its frozen deadline. Same text replays safely.',
    d.statement,
    result,
    async (req) => d.appeal(await person(req), id(req), d.statement.parse(req.body).reason),
    param,
  );
  register(
    'admin/discipline',
    'Current version. Operations and review grants required on all discipline administration endpoints.',
    null,
    schema(d.rules),
    async (req) => d.policy(await admin(req)),
  );
  register(
    'admin/discipline',
    'Append a policy from current version. warningAt < stopAt. Prospective only, including the appeal window for new complaints.',
    d.rules,
    schema(d.rules),
    async (req) => d.policy(await admin(req), d.rules.parse(req.body)),
  );
  register(
    'admin/violations',
    'Safety holds and appeals first. Administrative evidence references, never conversation contents.',
    null,
    schema(z.array(audit)),
    async (req) => d.list(await admin(req), true),
  );
  register(
    'admin/violations',
    'Order + scope identifies participant, optional settled ticket and decision without other effect. Otherwise require target UUID + externalRef. One incident per order, category and target or external reference. Permanent and pause require explicit proven safety finding. Pause requires assigned order.',
    d.issue,
    result,
    async (req) => d.record(await admin(req), d.issue.parse(req.body)),
  );
  register(
    'admin/violations/:id/review',
    'Uphold, lift, or reduce this sanction to a warning. Does not release custody or independent restrictions.',
    d.judgment,
    result,
    async (req) => d.decide(await admin(req), id(req), d.judgment.parse(req.body)),
    param,
  );
  register(
    'admin/violations/:id/clear',
    'Document clearance of this safety hold only. Custody requires the separate order execution workflow.',
    d.statement,
    result,
    async (req) => d.resume(await admin(req), id(req), d.statement.parse(req.body).reason),
    param,
  );
}
