import { administration } from './administration.js';
import { addressInput, savedAddress, addresses, saveAddress, removeAddress } from './addresses.js';
import { repeatSource } from './orders.js';
import * as identity from './identity.js';
import * as trust from './trust.js';
import { pushRoutes } from './push.js';
import { disciplineRoutes } from './discipline-routes.js';
import { ticketRoutes } from './ticket-routes.js';
import * as chat from './communication.js';
import { favorites, feedback, removeFavorite, myRating, reviewRatings } from './feedback.js';
import { financeRoutes } from './finance-routes.js';
import { command, execute, returnHome } from './execution.js';
import {
  quoteInput,
  confirmInput,
  market,
  choices,
  cancelPending,
  confirm,
  submit,
  publish,
  decline,
} from './offers.js';
import type { Express, Request } from 'express';
import { z } from 'zod';
import { transaction } from './db.js';
import { change, configure, coverage, coverageSchema } from './coverage.js';
import { assignedOrder, createOrder, preview, orderId, orderInput, readOrders } from './orders.js';
import { authorized, Failure, sessionId } from './security.js';

export function orderRoutes(app: Express, paths: Record<string, unknown>) {
  const json = (schema: unknown) => ({ 'application/json': { schema } });
  const schema = (s: z.ZodType) => z.toJSONSchema(s, { io: 'input' });
  const config = schema(coverageSchema);
  const order = {
    type: 'object',
    required: ['id', 'status', 'customer', 'created', 'request', 'commissionPiasters'],
    properties: {
      id: { type: 'integer' },
      status: { enum: ['awaiting_offers', 'assigned', 'completed', 'cancelled'] },
      cancelledBeforeAssignmentAt: {
        type: 'string',
        format: 'date-time',
        description:
          'Customer cancellation time without assignment. No confirmation, invitation or execution.',
      },
      invitation: schema(
        z
          .object({
            name: z.string(),
            replyUntil: z.iso.datetime(),
            offerUntil: z.iso.datetime().optional(),
            state: z.enum(['waiting', 'timeout', 'declined', 'offered', 'offerExpired', 'published']),
          })
          .describe(
            'Exclusive until explicit publication. State computed by server. Offered uses offer expiry independently of replyUntil.',
          ),
      ),
      execution: {
        type: 'object',
        description:
          'Present from assignment. Times are server instants. Arrival and completion are driver declarations. Review holds driver custody until admin resume or documented handover. Accrual does not prove payment.',
        properties: {
          version: { type: 'integer' },
          phase: {
            enum: [
              'assigned',
              'arrived',
              'started',
              'collected',
              'purchased',
              'review',
              'completed',
              'cancelled',
            ],
          },
          due: { type: 'boolean' },
          safetyHold: { type: 'boolean' },
          lateCancellationAllowed: { type: 'boolean' },
          arrivedAt: { type: 'string', format: 'date-time' },
          releasedAt: { type: ['string', 'null'], format: 'date-time' },
          arrivalDisputed: { type: 'boolean' },
          arrivalReviewed: { type: 'boolean' },
          lateCancellation: { type: 'boolean' },
          followUp: { enum: ['handover', 'completion', 'resolved'] },
          custody: { enum: ['driver', 'declaredDelivered', 'transferred'] },
          holder: { type: 'string' },
          proposal: {
            type: 'object',
            properties: {
              version: { type: 'integer' },
              lines: { type: 'array', items: { type: 'object' } },
              decision: { enum: ['pending', 'approved', 'withdrawn', 'rejected'] },
              limitPiasters: { type: 'integer' },
            },
          },
          receipt: {
            type: 'object',
            properties: {
              lines: { type: 'array', items: { type: 'object' } },
              costPiasters: { type: 'integer' },
              proposalVersion: { type: ['integer', 'null'] },
            },
          },
          accruedPiasters: { type: ['integer', 'null'] },
          history: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                version: { type: 'integer' },
                actor: { enum: ['driver', 'customer', 'admin'] },
                at: { type: 'string', format: 'date-time' },
                phase: { type: 'string' },
                command: schema(command),
              },
            },
          },
        },
      },
      confirmation: schema(
        z.object({
          offerId: z.uuid(),
          pricePiasters: z.int(),
          confirmedAt: z.iso.datetime(),
          arrivalAt: z.iso.datetime(),
          driver: z.string(),
          phone: z.string(),
          vehicle: z.string(),
          walletPhone: z
            .string()
            .optional()
            .describe('Declared transfer number on wallet orders only. Confirm ownership independently.'),
        }),
      ),
      customer: { type: 'string' },
      created: { type: 'integer', description: 'Unix milliseconds' },
      commissionPiasters: { type: 'integer', description: 'Frozen at creation, not posted' },
      request: {
        type: 'object',
        description:
          'Service details with frozen addresses, pricePiasters, budgetPiasters and UTC instant for scheduled orders',
        properties: {
          scheduledAt: { type: ['string', 'null'], format: 'date-time' },
          pricePiasters: { type: 'integer' },
          budgetPiasters: { type: ['integer', 'null'] },
        },
      },
    },
  };
  const list = { type: 'array', items: order };
  function register(
    path: string,
    summary: string,
    body: z.ZodType | null,
    output: unknown,
    handler: (req: Request) => Promise<unknown>,
    parameters: unknown[] = [],
  ) {
    const method = body ? 'post' : 'get';
    const url = '/api/' + path;
    const spec = url.replace(':id', '{id}');
    paths[spec] = {
      ...(paths[spec] ?? {}),
      [method]: {
        summary,
        parameters,
        security: path === 'help' || path === 'coverage' || path === 'shared/read' ? [] : [{ session: [] }],
        ...(body ? { requestBody: { required: true, content: json(schema(body)) } } : {}),
        responses: {
          200: { description: 'Success', content: json(output) },
          default: {
            description: path.startsWith('push/')
              ? '400 invalid event, key or endpoint, 401 expired session, 403 wrong role or stale session binding, 404 hidden, duplicate or stale delivery, 429 rate limited, 503 push unavailable'
              : /^(admin\/)?identity(\/|$)/.test(path)
                ? '400 invalid image, input or identityDate, 401 expired, 403 forbidden, 404 documentMissing, 409 documentChanged, keyConflict or inspectFirst, 429 slow, 503 unavailable (including audit failure)'
                : '400 invalid data or Cairo time, 401 session, 403 permissions or identity, 404 not visible, 409 unavailable coverage, stale settings, keyConflict, quoteChanged, quoteExpired, ineligible, assigned, orderCancelled, invitationChanged, alreadyRated, chatClosed, notCompleted, incidentClosed, caseChanged, caseAmount, appealExpired, alreadyAppealed, orderingBlocked, drivingBlocked, safetyHold, priorEffect or incidentExists',
            content: json({ type: 'object', properties: { error: { type: 'string' } } }),
          },
        },
      },
    };
    app[method](url, async (req, res) => {
      res.json(await handler(req));
    });
  }
  financeRoutes(app, paths, register);
  ticketRoutes(app, paths, register);
  disciplineRoutes(register);
  pushRoutes(register);
  administration(register);
  register(
    'coverage',
    'Money in piasters. Stopped regions or villages block new orders. Explicit directed rules override local or unrestricted travel. Between villages, either restricted endpoint requires an enabled route.',
    null,
    config,
    async () => transaction((c) => coverage(c)),
  );
  register(
    'admin/coverage',
    'Admin only. Use current version. Each direction is independent. Local trips allowed unless a self-route disables them.',
    change,
    config,
    async (req) =>
      configure((await authorized(req, 'admin', 'can_manage_accounts')).id, change.parse(req.body)),
  );
  register(
    'orders',
    'Create or replay one customer attempt. New purchases over purchaseVerificationLimit require an approved, current identity document. Reuse with changed normalized payload returns 409 keyConflict.',
    orderInput,
    order,
    async (req) =>
      createOrder(
        (await authorized(req, 'customer')).id,
        z.uuid().parse(req.get('Idempotency-Key')).toLowerCase(),
        orderInput.parse(req.body),
      ),
    [{ in: 'header', name: 'Idempotency-Key', required: true, schema: { type: 'string', format: 'uuid' } }],
  );
  const beforeId={in:'query',name:'before',schema:{type:'integer',minimum:1}};
  register('orders', 'Current customer only. Up to 50 descending IDs, before is exclusive.', null, list, async (req) =>
    readOrders((await authorized(req, 'customer')).id,undefined,orderId.optional().parse(req.query.before)),[beforeId],
  );
  register(
    'admin/orders',
    'Admin orders by exact number or 50 descending IDs before exclusive cursor',
    null,
    list,
    async (req) => {
      await authorized(req, 'admin', 'can_manage_accounts');
      return readOrders(null, orderId.optional().parse(req.query.number),orderId.optional().parse(req.query.before));
    },
    [beforeId,{ in: 'query', name: 'number', schema: { type: 'integer' } }],
  );
  register(
    'orders/:id',
    'Owner or admin. Other customers receive 404.',
    null,
    order,
    async (req) => {
      const user = await authorized(req);
      if (user.role === 'admin' && !user.permissions?.operations) throw new Failure(403, 'forbidden');
      const [result] = await readOrders(user.role === 'admin' ? null : user.id, orderId.parse(req.params.id));
      if (!result) throw new Failure(404, 'missing');
      return result;
    },
    [{ in: 'path', name: 'id', required: true, schema: { type: 'integer' } }],
  );

  const pathId = [{ in: 'path', name: 'id', required: true, schema: { type: 'integer' } }];
  const pricing = z.object({
    orderId: z.int(),
    replyUntil: z.iso
      .datetime()
      .optional()
      .describe('Exclusive invitation. Send scope exclusive before this instant.'),
    kind: z.enum(['ride', 'parcel', 'shopping']),
    origin: z.string(),
    destination: z.string(),
    scheduledAt: z.iso.datetime().nullable(),
    pricePiasters: z.int(),
    payment: z.enum(['wallet', 'cash']),
    passengers: z.int().optional(),
    luggage: z.boolean().optional(),
    payer: z.string().optional(),
    funding: z.enum(['customer', 'driver']).optional(),
    budgetPiasters: z.int().optional(),
    items: z.int().optional(),
    units: z.int().optional(),
  });
  const quote = z.object({ id: z.uuid(), eta: z.int(), pricePiasters: z.int(), expiresAt: z.iso.datetime() });
  const mine = quote.extend(pricing.shape).extend({
    status: z.enum(['active', 'expired', 'selected', 'closed']),
    orderStatus: z.string().optional(),
    due: z.boolean().optional(),
    phase: z.string().optional(),
  });
  const user = async (req: Request) => (await authorized(req, 'customer')).id;
  const reviewer = async (req: Request) => authorized(req, 'admin', 'can_identity');
  const documentRef = schema(identity.inspect);
  const privatePhoto = schema(
    z.object({ data: z.string().describe('Sensitive JPEG in base64. No storage or logging.') }),
  );
  register(
    'identity',
    'My version history for identity and optional license. No image data.',
    null,
    schema(z.array(identity.documentInfo)),
    async (req) => identity.mine(await user(req)),
  );
  register(
    'identity',
    'Encrypted private image, PNG/JPEG up to 2 MiB and 12 megapixels. License optional after driver application. Up to 20 uploads per IP in 15 minutes. previous is the latest version UUID or null. Replay the same attempt. Changed version or attempt conflicts return 409.',
    identity.upload,
    documentRef,
    async (req) => identity.submit(req, identity.upload.parse(req.body)),
  );
  register(
    'identity/inspect',
    'Audited self access to pending or current valid document.',
    identity.inspect,
    privatePhoto,
    async (req) => {
      await user(req);
      return identity.access(req, identity.inspect.parse(req.body).id, false);
    },
  );
  const queueParams = Object.entries(z.toJSONSchema(identity.queueQuery).properties!).map(
    ([name, schema]) => ({ name, schema, in: 'query' }),
  );
  register(
    'admin/identity',
    'Independent identity reviewer permission only. 20 records per page, pending by default.',
    null,
    schema(
      z.object({
        rows: z.array(identity.documentInfo.extend({ accountName: z.string() })),
        more: z.boolean(),
      }),
    ),
    async (req) => {
      await reviewer(req);
      return identity.queue(identity.queueQuery.parse(req.query));
    },
    queueParams,
  );
  register(
    'admin/identity/inspect',
    'Current pending or approved valid version only. Requires identity permission. Audit is committed before returning image.',
    identity.inspect,
    privatePhoto,
    async (req) => {
      await reviewer(req);
      return identity.access(req, identity.inspect.parse(req.body).id, true);
    },
  );
  register(
    'admin/identity/decision',
    'Inspect exact version first. Approval of a renewal replaces earlier approval. Revocation does not reinstate older versions. Expiry inclusive in Cairo. Superseded version or conflicting decision returns 409. Identical decision by same reviewer is replayable.',
    identity.decision,
    documentRef,
    async (req) => {
      await reviewer(req);
      const d = identity.decision.parse(req.body);
      return identity.access(req, d.id, true, d);
    },
  );
  const operations = async (req: Request) => (await authorized(req, 'admin', 'can_manage_accounts')).id;
  register(
    'admin/trust',
    'Current badge thresholds and share duration; operations permission.',
    null,
    schema(trust.policy),
    async (req) => trust.settings(await operations(req)),
  );
  register(
    'admin/trust',
    'New version. Existing expirations unchanged; badges evaluated on next read.',
    trust.policy,
    schema(trust.policy),
    async (req) => trust.settings(await operations(req), trust.policy.parse(req.body)),
  );
  register(
    'orders/:id/share',
    'Owner preview and existing expiry. Raw token cannot be recovered.',
    null,
    schema(trust.preview),
    async (req) => trust.manageShare(await user(req), orderId.parse(req.params.id)),
    pathId,
  );
  const shareAction = z.strictObject({ action: z.enum(['issue', 'revoke']) });
  register(
    'orders/:id/share',
    'Owner: issue replaces previous link for an assigned order. Revoke is idempotent. Completion keeps valid links until expiry. Cancellation stops reads.',
    shareAction,
    schema(z.union([trust.preview.extend({ token: z.string() }), z.object({ ok: z.literal(true) })])),
    async (req) =>
      trust.manageShare(await user(req), orderId.parse(req.params.id), shareAction.parse(req.body).action),
    pathId,
  );
  register(
    'shared/read',
    'Public, no session. Send fragment token in JSON only. Never cached. Revoked, cancelled or expired returns 404.',
    trust.tokenInput,
    schema(trust.shared),
    async (req) => trust.readShare(trust.tokenInput.parse(req.body).token),
  );
  const addressId = [{ in: 'path', name: 'id', required: true, schema: { type: 'string', format: 'uuid' } }];
  const changed = schema(z.object({ id: z.uuid() }));
  register(
    'addresses',
    'My address book with current village and region, including stopped villages.',
    null,
    schema(z.array(savedAddress)),
    async (req) => addresses(await user(req)),
  );
  register('addresses', 'Save a private address by official villageId or free-form village name. Does not create a village.', addressInput, changed, async (req) =>
    saveAddress(await user(req), addressInput.parse(req.body)),
  );
  register(
    'addresses/:id',
    'Replace my address without changing existing orders.',
    addressInput,
    changed,
    async (req) => saveAddress(await user(req), addressInput.parse(req.body), z.uuid().parse(req.params.id)),
    addressId,
  );
  register(
    'addresses/:id/remove',
    'Delete my address only. Order snapshots stay unchanged.',
    z.strictObject({}),
    changed,
    async (req) => {
      const owner = await user(req);
      z.strictObject({}).parse(req.body);
      return removeAddress(owner, z.uuid().parse(req.params.id));
    },
    addressId,
  );
  register(
    'orders/:id/repeat',
    'Owner only. Read original service fields and historical addresses for review. No assignment or booking instant. Submit via POST /orders with a fresh Idempotency-Key.',
    null,
    schema(
      z.object({
        id: z.int(),
        request: z
          .looseObject({ kind: z.enum(['ride', 'parcel', 'shopping']) })
          .describe(
            'Immutable service inputs including pickup and destination with optional villageId, village, optional pickup zoneId, area, landmark, optional street and notes.',
          ),
        pricePiasters: z.int(),
        budgetPiasters: z.int().nullable(),
        agreedPiasters: z.int().nullable(),
        scheduled: z.boolean(),
      }),
    ),
    async (req) => repeatSource(await user(req), orderId.parse(req.params.id)),
    pathId,
  );
  const id = (req: Request) => orderId.parse(req.params.id);
  const message = schema(
    z.object({
      id: z.int(),
      mine: z.boolean(),
      text: z.string(),
      attachment: z.enum(['product', 'invoice']).nullable(),
      createdAt: z.iso.datetime(),
    }),
  );
  const queryParam = (name: string) => ({ name, in: 'query', schema: { type: 'integer', minimum: 1 } });
  register(
    'orders/:id/messages',
    'Owner or selected approved driver only. Last 30 in ascending order. Use before for older or after for missed rows, never both. Closed threads are read-only.',
    null,
    {
      type: 'object',
      properties: {
        open: { type: 'boolean' },
        more: { type: 'boolean' },
        rows: { type: 'array', items: message },
      },
    },
    async (req) => {
      await user(req);
      return chat.history(sessionId(req), id(req), chat.pagination.parse(req.query));
    },
    [...pathId, queryParam('before'), queryParam('after')],
  );
  register(
    'orders/:id/messages',
    'Assigned participants. Same attempt UUID and body replay even after closure. Changed body returns 409. Shopping product images for both participants, invoices for selected driver only. No change to terms or payments.',
    chat.messageInput,
    message,
    async (req) => {
      await user(req);
      return chat.send(sessionId(req), id(req), chat.messageInput.parse(req.body));
    },
    pathId,
  );
  paths['/api/orders/{id}/messages/{messageId}/image'] = {
    get: {
      summary: 'Private re-encoded shopping image, participants only. No admin access.',
      security: [{ session: [] }],
      parameters: [...pathId, { ...pathId[0], name: 'messageId' }],
      responses: {
        200: {
          description: 'Private JPEG',
          content: { 'image/jpeg': { schema: { type: 'string', format: 'binary' } } },
        },
        404: { description: 'Not visible' },
      },
    },
  };
  app.get('/api/orders/:id/messages/:messageId/image', async (req, res) => {
    await user(req);
    res
      .type('image/jpeg')
      .send(await chat.picture(sessionId(req), id(req), orderId.parse(req.params.messageId)));
  });
  const notice = z.object({
    id: z.int(),
    orderId: z.int().optional(),
    audience: z.enum(['driver', 'customer']),
    event: chat.events,
    scheduledAt: z.iso
      .datetime({ offset: true })
      .optional()
      .describe('Service instant for a booking reminder. Display in Africa/Cairo.'),
    violationId: z.int().optional(),
    ticketId: z.int().optional(),
    read: z.boolean(),
    createdAt: z.iso.datetime(),
  });
  register(
    'notifications',
    'Current account only. Latest 30 first. Booking reminders are hidden after cancellation or service time. Offer events are historical; fetch the current order before acting. A non-null ticketId links to a complaint. Otherwise audience determines the order link.',
    null,
    schema(
      z.object({
        rows: z.array(notice),
        more: z.boolean(),
        unread: z.int(),
        refreshAfterMs: z
          .number()
          .nullable()
          .describe('Next booking reminder expiry relative to server time'),
      }),
    ),
    async (req) => chat.inbox(await user(req), orderId.optional().parse(req.query.before)),
    [queryParam('before')],
  );
  register(
    'notifications/:id/read',
    'Recipient only. Idempotent.',
    z.strictObject({}),
    schema(z.object({ ok: z.boolean() })),
    async (req) => {
      z.strictObject({}).parse(req.body);
      return chat.markRead(await user(req), id(req));
    },
    pathId,
  );
  const rating = z
    .union([z.number(), z.null(), z.literal('limited')])
    .describe(
      'Null means new. Limited hides the mean below the distinct reviewer threshold. No public review metadata.',
    );
  const score = z.int().min(1).max(5);
  const vote = z.strictObject({ score }),
    save = z.strictObject({ saved: z.boolean() }),
    remove = z.strictObject({ driverId: z.uuid() }),
    empty = z.strictObject({});
  const result = schema(z.object({ score: score.nullable(), saved: z.boolean() })),
    ok = schema(z.object({ ok: z.literal(true) }));
  register(
    'orders/:id/feedback',
    'Completed participant only. Own vote and favorite flag.',
    null,
    result,
    async (req) => feedback(await user(req), id(req)),
    pathId,
  );
  register(
    'orders/:id/rating',
    'One score per completed participant. Same score replays, different score returns 409.',
    vote,
    result,
    async (req) => feedback(await user(req), id(req), vote.parse(req.body)),
    pathId,
  );
  register(
    'orders/:id/favorite',
    'Completed owner saves or removes the selected driver.',
    save,
    result,
    async (req) => feedback(await user(req), id(req), save.parse(req.body)),
    pathId,
  );
  register(
    'admin/orders/:id/ratings',
    'Administrator audit only.',
    null,
    schema(
      z.array(
        z.object({
          raterId: z.uuid(),
          targetId: z.uuid(),
          targetRole: z.enum(['customer', 'driver']),
          score,
          createdAt: z.iso.datetime(),
        }),
      ),
    ),
    async (req) => {
      await authorized(req, 'admin', 'can_manage_accounts');
      return reviewRatings(id(req));
    },
    pathId,
  );
  register(
    'driver/rating',
    'Own masked driver rating.',
    null,
    schema(z.object({ rating, badges: trust.badges })),
    async (req) => myRating(await user(req)),
  );
  register(
    'favorites',
    'Private saved list. Does not promise eligibility.',
    null,
    schema(z.array(z.object({ driverId: z.uuid(), name: z.string(), rating }))),
    async (req) => favorites(await user(req)),
  );
  register('favorites/remove', 'Remove from own list only.', remove, ok, async (req) =>
    removeFavorite(await user(req), remove.parse(req.body).driverId),
  );
  register(
    'favorites/check',
    'Preview specific request with favoriteId. No reservation. Rechecked on creation.',
    orderInput,
    ok,
    async (req) => preview(await user(req), orderInput.parse(req.body)),
  );
  const refusal=z.strictObject({scope:z.enum(['exclusive','public']).default('exclusive')});
  register(
    'driver/orders/:id/decline',
    'Exclusive by default. Public hides an unquoted request only for the current eligible driver.',
    refusal,
    ok,
    async (req) => {
      return decline(await user(req), id(req), refusal.parse(req.body).scope);
    },
    pathId,
  );
  register(
    'orders/:id/cancel-pending',
    'Owner only. Cancel public or direct awaiting_offers, close active quotes and record one event. Replay returns the cancelled order. 404 for other owners, 409 if already assigned. Never cancels an assigned service.',
    empty,
    order,
    async (req) => {
      empty.parse(req.body);
      return cancelPending(await user(req), id(req));
    },
    pathId,
  );
  register(
    'orders/:id/publish',
    'Owner releases same order after decline, timeout without offer or offer expiry. Safe to replay. Stale exclusive replies return 409.',
    empty,
    order,
    async (req) => {
      empty.parse(req.body);
      return publish(await user(req), id(req));
    },
    pathId,
  );
  register(
    'driver/market',
    'Approved driver only. Pricing summaries, no contact or precise address. Closed quotes with phase cancelled indicate cancellation before assignment. Shopping quotes cover delivery only.',
    null,
    schema(
      z.object({
        available: z.boolean(),
        debt: z.int(),
        limit: z.int(),
        blocked: z.boolean(),
        penaltyBlocked: z.boolean(),
        temporary: z.object({ until: z.iso.datetime(), orderId: z.int().nullable() }).nullable(),
        village: z.string().nullable(),
        cancelledInvitations: z.array(z.int()),
        jobs: z.array(pricing),
        offers: z.array(mine),
      }),
    ),
    async (req) => market(await user(req)),
  );
  register(
    'driver/orders/:id/offers',
    'ETA in minutes. Exclusive replies are final. For public offers send replaceId to revise an active quote. New UUID per revision. Identical active renewals keep the pending notification. The owner must choose even at proposed price.',
    quoteInput,
    schema(quote),
    async (req) => submit(await user(req), id(req), quoteInput.parse(req.body)),
    pathId,
  );
  register(
    'driver/orders/:id',
    'Approved assigned driver only. Private details.',
    null,
    order,
    async (req) => assignedOrder(await user(req), id(req)),
    pathId,
  );
  register(
    'orders/:id/offers',
    'Owner only. Unexpired offers. Null rating means new driver.',
    null,
    schema(
      z.array(
        quote.extend({ driver: z.string(), rating, badges: trust.badges, serverTime: z.iso.datetime() }),
      ),
    ),
    async (req) => choices(await user(req), id(req)),
    pathId,
  );
  register(
    'orders/:id/confirm',
    'Owner only. Replay same offer UUID and piasters for the confirmed order. Conflicts return 409. Scheduled bookings persist a reminder deadline at confirmation (BOOKING_REMINDER_SECONDS, default 1800). Arrival is confirmation + ETA or scheduled instant. Busy from arrival minus ETA through execution and transfer.',
    confirmInput,
    order,
    async (req) => confirm(await user(req), id(req), confirmInput.parse(req.body)),
    pathId,
  );

  register(
    'orders/:id/actions',
    'Owner, approved selected driver or admin. Use execution.version. Same actor and command replay safely, stale edits return 409. Driver arrives when due then starts ride, picks up parcel or proposes a full indexed basket and spending limit (zero quantity omits a line), then purchases and declares completion. The current identity requirement applies to proposed and approved high limits and purchases exceeding the original budget. Owner approves/rejects the exact proposalVersion or disputes arrival/completion. Cancel after custody or driver failure opens review. Admin resumes delivery, records handover with holder and evidence reference, or resolves a follow-up.',
    command,
    order,
    async (req) => execute(await authorized(req), id(req), command.parse(req.body)),
    pathId,
  );
  register(
    'driver/return-home',
    'Give up destination permission without changing the approved home village.',
    z.strictObject({}),
    schema(z.object({ ok: z.literal(true) })),
    async (req) => {
      const driver = await user(req);
      z.strictObject({}).parse(req.body);
      return returnHome(driver);
    },
  );
}
