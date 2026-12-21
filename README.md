# Wasla · وصلة | API

A Node.js modular monolith for local rides, parcel delivery and shopping. Explore a private synthetic workspace in the [Angular demo](https://wasla-ziad.vercel.app/login) or read the [OpenAPI contract](https://wasla-api-ziad.vercel.app/api/openapi.json).

## Features and architecture

- Express 5, TypeScript, Zod, PostgreSQL, pg and versioned SQL migrations. Orders keep historical addresses and commission snapshots. Order and driver locks serialize confirmation against cancellations and conflicting bookings.
- Cookie sessions, Argon2id, administrator MFA, recovery, encrypted identity documents, audited reviews, disputes and penalties.
- Participant-only order chat, notifications, Socket.IO, durable reminder and Web Push jobs. Driver statements include accruals and reviewed settlements. Payments take place outside the platform.
- The public portfolio routes every browser to an expiring PostgreSQL schema. A second HttpOnly cookie selects its workspace. SET LOCAL binds queries to one transaction, including on pooled connections. Demo administrators have a restricted write allowlist. A tour can update its own service area, content and operating policies. Personal uploads, recovery, registration, permanent suspensions and external transfers remain unavailable. Settlement submissions use a server-generated test image. Anonymous order links resolve a token digest to the issuing workspace and cannot outlive it.

## Installation and database

Use Node 22.12+ and PostgreSQL with an empty local database. From the repository root run:

```sh
npm ci
cp .env.example .env
# Set the local database URL and the exact Angular origin
npm run migrate
npm run seed
npm run dev
```

For a local tour with the [frontend](https://github.com/Ziadal3tar/wasla-frontend) built into the common parent directory, use a local role with CREATEDB. Run **npm run portfolio:seed** then **npm run portfolio**. The launcher creates a separate wasla_portfolio database and a private key in the user home directory. Visit http://127.0.0.1:4207/login. The tour lasts one hour, with at most 24 simultaneous workspaces. Expired schemas are reclaimed on subsequent logins.

## Environment variables

| Name | Meaning |
| --- | --- |
| DATABASE_URL | Private PostgreSQL connection string. Public deployment requires wasla_portfolio and sslmode=verify-full |
| ORIGIN | Exact browser origin, including scheme and optional port |
| PORT / NODE_ENV | Local port and development, test or production |
| PORTFOLIO_MODE | Explicit true for the isolated public installation only |
| PORTFOLIO_SOCKET_ORIGIN | Public HTTPS origin of the Socket.IO server, set in vercel.json |
| IDENTITY_KEY | Private random 32-byte hex key for synthetic encrypted files. Keep outside Git |
| WASLA_KEY_DIR / WASLA_PUSH_DIR | External key directories for private deployments only |

## API documentation and testing

[Live readiness](https://wasla-api-ziad.vercel.app/api/health/ready) · [API configuration](https://wasla-api-ziad.vercel.app/api/portfolio). Access authenticated endpoints through the frontend same-origin proxy. The contract covers the full application. Public tour restrictions apply even when a route is described there.

Run **npm run check**, **npm run build**, **npm test**. The suite creates disposable databases on loopback only. Use development mode and leave PORTFOLIO_MODE off. Install Chrome and clone the frontend alongside this repository to run **npm run e2e**. Test an initialized tour separately via **npm run e2e:portfolio**, optionally with TOUR_ORIGIN. Run **npm run e2e:tour** on a fresh local tour server to cover all three services, village management, guest help, sharing, settlements and account controls. The latter only accepts loopback URLs. Run browser suites separately and allow a minute between bursts from the same IP.

## Deployment

The Vercel entry point in api/index.mjs requires portfolio mode. Inject secrets into production only. Use the pooled Neon endpoint in Frankfurt. Run **npm run initialize:cloud** once on a trusted machine using the portfolio environment. Deploy the main branch and verify readiness. REST uses a same-origin rewrite. WebSocket connects directly after a single-use, 30-second ticket exchange. No session cookie is exposed to JavaScript. The tour processes due events on inbox and market reads and reconciles open clients periodically across instances. Private installations use the persistent Node server and workers. This portfolio is for synthetic exploration only.

### Tour lifecycle and diagnostics

A new session reserves a workspace under a short allocation lock. New schemas apply the ordered migration bundle with the same SHA-256 ledger as incremental upgrades. The login path never drops schemas. Vercel waitUntil runs a bounded cleanup pass with a separate lock, one expired workspace per transaction, after a two-minute grace period. Subsequent allocations retry interrupted cleanup. A safety cap bounds residual storage to 48 workspaces including up to 24 active ones.

Filter runtime logs by the X-Request-Id response header. The tourFailure record exposes only the stage, SQLSTATE when available, request ID and pool counters. Use test/portfolio-cleanup.test.ts to reproduce a backlog with 13 expired workspaces and concurrent visitors on disposable local PostgreSQL.
