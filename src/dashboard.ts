import type { Express } from 'express';
import { z } from 'zod';
import { pool } from './db.js';
import { authorized, Failure, view } from './security.js';

const filters = z.strictObject({
  period: z.enum(['all', 'today', 'week']).default('all'),
  village: z.uuid().optional(),
  kind: z.enum(['ride', 'parcel', 'shopping']).optional(),
});
const bounds = `WITH local_day AS (
  SELECT (statement_timestamp() AT TIME ZONE 'Africa/Cairo')::date AS today,
         $1::text AS period, $2::uuid AS village, $3::text AS service_kind
), f AS (
 SELECT village, service_kind, CASE WHEN period='all' THEN '-infinity'::timestamptz
 ELSE (today - CASE WHEN period='week' THEN 6 ELSE 0 END)::timestamp AT TIME ZONE 'Africa/Cairo' END AS since,
 (today+1)::timestamp AT TIME ZONE 'Africa/Cairo' AS until FROM local_day)`;

type Metric = { from: string; columns: string; value?: string; accounts?: boolean };
// Only server constants enter SQL. Both the card and the page consume the same relation.
function account(condition: string): Metric {
  return {
    accounts: true,
    from: `accounts a WHERE a.role='customer' AND (${condition})`,
    columns:
      'a.id,phone,name,role,identity_status(a.id) AS effective,version,suspended,phone_verified,verification_note,profile,driver_status,review_note,change_request,available',
  };
}
function orders(condition: string): Metric {
  return {
    from: `orders o CROSS JOIN f WHERE o.created_at >= since AND o.created_at < until
   AND (village IS NULL OR o.origin=village) AND (service_kind IS NULL OR o.kind=service_kind) AND (${condition})`,
    columns: 'o.id,o.kind,o.status,o.scheduled_at AS "scheduledAt"',
  };
}
function ticket(condition: string): Metric {
  return { from: 'tickets WHERE ' + condition, columns: 'id,order_id AS "orderId",status,urgent' };
}
function entry(kind: 'payment' | 'commission'): Metric {
  const value = kind === 'payment' ? '-e.amount' : 'e.amount';
  return {
    from: `finance_entries e CROSS JOIN f WHERE e.kind='${kind}' AND e.posted_at >= since AND e.posted_at < until`,
    columns: `e.id,e.driver_id AS "driverId",${value} AS amount`,
    value,
  };
}
const definitions = {
  identity: { verification: { from: "identity_cases WHERE state='pending'", columns: 'id,kind' } },
  operations: {
    customers: account('true'),
    approved: account("driver_status='approved'"),
    available: account("driver_status='approved' AND available AND NOT suspended"),
    joining: account("driver_status IN ('waiting','reviewing')"),

    changes: account("change_request->>'status'='pending'"),
    active: orders("o.status IN ('assigned','awaiting_offers')"),
    completed: orders("o.status='completed'"),
    cancelled: orders("o.status='cancelled'"),
    upcoming: orders("o.status='assigned' AND o.scheduled_at>statement_timestamp()"),
  },
  review: {
    urgent: ticket("urgent AND status IN ('open','appealed')"),
    open: ticket("NOT urgent AND status='open'"),
    waiting: ticket("status='waiting'"),
    appealed: ticket("status='appealed'"),
  },
  joint: {
    appeals: {
      from: 'violation_appeals a LEFT JOIN violation_reviews r USING(violation_id) WHERE r.violation_id IS NULL',
      columns: 'a.violation_id AS id',
    },
  },
  finance: {
    pending: {
      from: 'settlements s LEFT JOIN settlement_decisions d ON d.settlement_id=s.id WHERE d.settlement_id IS NULL',
      columns: 's.id,s.amount_piasters AS amount',
    },
    commissions: entry('commission'),
    paid: entry('payment'),
    debt: {
      from: 'driver_balances b JOIN accounts a ON a.id=b.driver_id WHERE debt<>0',
      columns: "b.driver_id AS id,debt AS amount,a.profile->>'name' AS name",
      value: 'debt',
    },
  },
};
const keys = Object.values(definitions).flatMap((group) => Object.keys(group));
const page = filters.extend({
  board: z.enum(keys),
  page: z.coerce.number().int().min(1).max(10000000).default(1),
});
const summary = z.object({
  metrics: z.partialRecord(z.enum(keys), z.int()),
  villages: z.array(z.object({ id: z.uuid(), name: z.string() })),
});
const result = z.object({
  total: z.int(),
  amount: z.int().optional(),
  rows: z.array(z.looseObject({ id: z.union([z.int(), z.uuid()]) })).max(10),
});

export function dashboardRoutes(app: Express, paths: Record<string, unknown>) {
  for (const list of [false, true]) {
    const path = '/api/admin/dashboard' + (list ? '/list' : '');
    const schema = z.toJSONSchema(list ? page : filters);
    paths[path] = {
      get: {
        summary: list
          ? 'Filtered admin records, 10 per page. Account rows use the existing account view.'
          : 'Permitted counters only. Money in piasters.',
        description:
          'Cairo today or last seven calendar days including today. Period filters creation and ledger posting. Village (origin) and kind filter orders only. Debt, accounts and queues are current. Upcoming is a subset of active. Urgent includes urgent appeals. Independent identity grant for document reviews. Operations for orders/accounts, review for tickets, both for violation appeals, finance for ledger and settlements.',
        security: [{ session: [] }],
        parameters: Object.entries(schema.properties!).map(([name, schema]) => ({
          in: 'query',
          name,
          required: name === 'board',
          schema,
        })),
        responses: {
          200: {
            description: 'Snapshot',
            content: { 'application/json': { schema: z.toJSONSchema(list ? result : summary) } },
          },
          400: { description: 'Invalid filters' },
          401: { description: 'Session required' },
          403: { description: 'Permission required' },
        },
      },
    };
    app.get(path, async (req, res) => {
      const p = (await authorized(req, 'admin')).permissions!;
      const metrics: Record<string, Metric> = {
        ...(p.identity && definitions.identity),
        ...(p.operations && definitions.operations),
        ...(p.review && definitions.review),
        ...(p.operations && p.review && definitions.joint),
        ...(p.finance && definitions.finance),
      };
      const requestPage = list ? page.parse(req.query) : undefined;
      const q = requestPage ?? filters.parse(req.query);
      const args = [q.period, q.village ?? null, q.kind ?? null];
      if (requestPage) {
        const key = requestPage.board;
        if (!Object.hasOwn(metrics, key)) throw new Failure(403, 'forbidden');
        const m = metrics[key];
        const {
          rows: [data],
        } = await pool.query(
          `${bounds}, matches AS (SELECT ${m.columns} FROM ${m.from})
         SELECT (SELECT count(*)::int FROM matches) AS total, ${m.value ? '(SELECT coalesce(sum(amount),0)::text FROM matches) AS amount,' : ''} coalesce((SELECT json_agg(x) FROM
          (SELECT * FROM matches ORDER BY id DESC LIMIT 10 OFFSET $4) x),'[]') AS rows`,
          [...args, (requestPage.page - 1) * 10],
        );
        if (m.value) data.amount = Number(data.amount);
        if (m.accounts) data.rows = data.rows.map(view);
        res.json(result.parse(data));
        return;
      }
      const counts = Object.entries(metrics).map(
        ([key, m]) =>
          `'${key}',(SELECT ${m.value ? 'coalesce(sum(' + m.value + '),0)' : 'count(*)'} FROM ${m.from})`,
      );
      const villages = p.operations
        ? "(SELECT json_agg(json_build_object('id',id,'name',name) ORDER BY name) FROM villages)"
        : "'[]'::json";
      const {
        rows: [data],
      } = await pool.query(
        `${bounds} SELECT json_build_object(${counts.join(',')}) AS metrics,
       coalesce(${villages},'[]') AS villages`,
        args,
      );
      res.json(summary.parse(data));
    });
  }
}
