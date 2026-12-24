# Tomato Live

Tomato Live is a single deployable backend for order dispatch and live tracking. Planned modules are auth, orders, payments, riders, dispatch, tracking, and support. This repository currently contains the **foundation module only**. No hosted link or test login exists yet.

## Setup

Requires Node.js 22+, npm, and Docker Compose.

```powershell
Copy-Item .env.example .env
docker compose up -d postgres redis
npm install
npm run dev
```

OpenAPI UI: `http://localhost:3001/docs`. The foundation does not yet connect application repositories to PostgreSQL or Redis; those are planned module work.

## Environment

See [.env.example](.env.example). `JWT_SECRET` must be at least 32 characters. `PAYMENT_WEBHOOK_SECRET` defaults in the example to the mock contract value `whsec_aiopen_r2_test`; use environment configuration and never commit a production secret. `EVAL_ENABLED` is false by default.

## Deploying to Railway

`railway.json` sets the build, pre-deploy migration (`npm run migrate`), start command and the `/health` check. The API and the BullMQ dispatch worker run in one service. Add a Postgres and a Redis service to the project, then set these variables on the app service.

| Variable | Needed |
|---|---|
| `DATABASE_URL` | Required. Reference the Postgres service's variable. |
| `REDIS_URL` | Required. Reference the Redis service's variable. |
| `JWT_SECRET` | Required, at least 32 characters. |
| `PAYMENT_WEBHOOK_SECRET` | Required. Do not reuse the mock value from `.env.example`. |
| `EVAL_ENABLED` | Optional, off by default. When on, anyone can create test accounts. |
| `ANTHROPIC_API_KEY` | Optional. Without it and `SUPPORT_MODEL`, support answers without AI. |
| `SUPPORT_MODEL` | Optional. |
| `PORT` | Set by Railway. |
| `DATABASE_SSL` | Optional, off by default. Encrypts without verifying the certificate. |
| `DISPATCH_RADIUS_KM` | Optional. Validated at startup, but dispatch currently uses a fixed 5 km radius. |
| `NODE_ENV` | Optional. Use `production`. |
| `ADMIN_EMAIL` | Only for `npm run db:seed-admin`. |
| `ADMIN_PASSWORD` | Only for `npm run db:seed-admin`. |
| `TEST_DATABASE_URL` | Tests only. Do not set it on Railway. |
| `SIMULATE_BASE` | Simulator only. |

## Contract defaults (assumptions)

The prompt leaves these fields unspecified; these are proposed defaults pending review:

- Amounts are integer minor currency units (for example, cents); currency defaults to USD.
- Order creation accepts `restaurant_id`, `items` (`product_id`, `quantity`, `unit_price`), and `delivery_address` (`line1`, `city`, `lat`, `lng`). Prices are server checked once restaurant/product data exists.
- The mock payment amount is compared to `orders.total` in the same integer minor units.
- Support will use tools named `list_customer_orders` and `get_customer_order`; each tool must scope by the authenticated customer. Tool names and response fields need confirmation before support implementation.
- Test actor creation is available only when `EVAL_ENABLED=true`; generated actor tokens use the same JWT role claims as normal auth.

No test logins are seeded in the foundation.

## API and SSE usage

The agreed paths are `POST /api/orders` (with `Idempotency-Key`), `POST /api/orders/:id/status`, rider location and offer routes, `GET /api/orders/:id`, `GET /api/orders/:id/track` (SSE), `POST /api/support/ask`, `POST /api/payments/webhook`, and gated `POST /api/eval/actors`. Route payloads beyond those explicitly given are pending the proposed defaults above. SSE event shape is not specified yet.

## Order cancellation rules

- Customers may cancel their own order while it is `PLACED`, `ACCEPTED`, or `READY`.
- Admins may cancel an order while it is `PLACED`, `ACCEPTED`, or `READY`.
- Restaurants and riders cannot cancel orders. Orders cannot be cancelled after pickup.
- Every cancellation is recorded in `order_status_history` with its actor.

## Tests and simulator

Run tests with `npm test`. Orders integration tests use `TEST_DATABASE_URL` (defaults to `postgres://tomato:tomato@localhost:5432/tomato_live_test`) and require a local PostgreSQL server. The test database tables are cleared between tests. The simulator and its command are not implemented yet; they will be added with the simulator module.

## Feature status

| Feature | Status |
|---|---|
| Fastify foundation, config validation, shared error shape, OpenAPI UI | Implemented; awaiting your confirmation |
| PostgreSQL/Redis runtime integration and migrations | Planned |
| Auth, eval hooks, orders, payments, riders, dispatch, tracking, support | Planned |
| Hosted deployment and live link | Blocked on deployment target/credentials; not deployed |

## AI usage log

AI assisted with the initial scaffold, proposed assumptions, and documentation. No AI support endpoint is implemented yet.
