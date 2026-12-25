# Tomato Live

Tomato Live is a Fastify API for customer orders, restaurant status changes, rider dispatch and tracking, payment webhooks, and customer support. PostgreSQL stores accounts and order state. Redis stores rider GEO/last-seen data and carries tracking updates; BullMQ runs dispatch jobs.

**Live service:** https://tomato-live-production-6612ded8.up.railway.app<br>
**OpenAPI docs:** [/docs](https://tomato-live-production-6612ded8.up.railway.app/docs)<br>
**Health:** [/health](https://tomato-live-production-6612ded8.up.railway.app/health)

## Local setup

Requires Node.js, npm, and Docker Compose. Copy `.env.example` to `.env` and set a `JWT_SECRET` of at least 32 characters. The app's default port is 3000; set `PORT=3001` if you want the local API on 3001. The compose file maps Postgres host port 5433 to container port 5432, while `.env.example` uses host port 5432. Make those agree before starting: either change compose to `5432:5432`, or change both database URLs in `.env` to port 5433. `TEST_DATABASE_URL` is read by integration tests.

```powershell
Copy-Item .env.example .env
docker compose up -d postgres redis
npm install
npm run db:migrate
npm run dev
```

The migration command above is the source-running script. `npm run migrate` runs the compiled migration at `dist/db/migrate.js`, so run `npm run build` first when using it. The package scripts are:

```text
npm run db:migrate   # apply SQL migrations through tsx
npm run dev          # watch the API using .env
npm test             # Vitest suite (integration tests require Postgres and Redis)
npm run build        # TypeScript compile and copy migrations
npm run migrate      # apply migrations from dist after build
npm run simulate     # load simulator; requires EVAL_ENABLED=true
```

The simulator accepts `--orders N`, `--riders N`, and `--base URL`; its defaults are 300 orders, 100 riders, and localhost using `PORT` (default 3000). It creates actors through the eval endpoint, so enable `EVAL_ENABLED=true` for a local simulation.

## Tokens and test actors

Protected routes use `Authorization: Bearer <token>`. For temporary test identities, set `EVAL_ENABLED=true` and call:

```bash
curl -X POST http://localhost:3001/api/eval/actors \
  -H 'content-type: application/json' \
  -d '{"riders":1,"restaurants":1,"customers":1,"near":{"lat":12.97,"lng":77.59},"rider_capacity":2}'
```

The response contains `id` and signed `token` values in `riders`, `restaurants`, and `customers`. Eval actors are persisted and the route is not registered when `EVAL_ENABLED=false`.

Normal user tokens come from registration and login. Registration accepts customer, restaurant, or rider (password 12–128 characters); admin is not a public registration role.

```bash
curl -X POST http://localhost:3001/api/auth/register \
  -H 'content-type: application/json' \
  -d '{"email":"customer@example.test","password":"long-enough-password","role":"customer"}'

curl -X POST http://localhost:3001/api/auth/login \
  -H 'content-type: application/json' \
  -d '{"email":"customer@example.test","password":"long-enough-password"}'
```

To create an admin, set `ADMIN_EMAIL` and `ADMIN_PASSWORD` (at least 12 characters) in `.env`, then run `npm run db:seed-admin`. The seed is idempotent by email and does not change an existing account's role or password. Log in with that email and password to obtain the admin token.

## API examples

Examples use `BASE` as the local URL and `TOKEN` as a token for the required role. Use the matching customer's, restaurant's, rider's, or admin's token. The API validates UUIDs and role/ownership for protected operations.

### Create and read an order

`total` is a positive INR amount, up to 1,000,000. `delivery_location` is optional and contains latitude/longitude. The idempotency key is scoped to the customer; replaying the same key and body returns the existing order, while a different body returns 409.

```bash
curl -X POST "$BASE/api/orders" \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -H 'Idempotency-Key: checkout-001' \
  -d '{"restaurant_id":"RESTAURANT_UUID","total":425.50,"delivery_location":{"lat":12.9716,"lng":77.5946}}'

curl "$BASE/api/orders/ORDER_UUID" -H "Authorization: Bearer $TOKEN"
```

### Advance order status

```bash
curl -X POST "$BASE/api/orders/ORDER_UUID/status" \
  -H "Authorization: Bearer $RESTAURANT_TOKEN" -H 'content-type: application/json' \
  -d '{"status":"ACCEPTED"}'
```

Accepted requires a successful payment. The restaurant can then set `READY`; the assigned rider can set `PICKED_UP` and `DELIVERED`. A customer can cancel their order, or an admin can cancel any order, before pickup.

### Rider location, offers, and acceptance

```bash
curl -X POST "$BASE/api/riders/RIDER_UUID/location" \
  -H "Authorization: Bearer $RIDER_TOKEN" -H 'content-type: application/json' \
  -d '{"lat":12.9716,"lng":77.5946}'

curl "$BASE/api/riders/RIDER_UUID/offers" -H "Authorization: Bearer $RIDER_TOKEN"
curl -X POST "$BASE/api/riders/RIDER_UUID/offers/OFFER_UUID/accept" \
  -H "Authorization: Bearer $RIDER_TOKEN"
```

Location writes update Redis GEO and last-seen. The offers response is `{ "offers": [{"offer_id":"…","order_id":"…"}] }`. An offer expires after 30 seconds; unavailable/expired, already assigned, and at-capacity accepts return 409.

### Track an order with SSE

```bash
curl -N "$BASE/api/orders/ORDER_UUID/track" \
  -H "Authorization: Bearer $TOKEN"
# Or pass ?token=JWT when an EventSource client cannot set headers.
```

The stream emits `event: status` with `{ "status":"…", "riderId":"…" }`, then a `location` event when a position exists. Location data is `{ "riderId":"…", "lat":12.97, "lng":77.59, "etaSeconds":123 }`; ETA is null if the applicable destination is unavailable. Before pickup ETA targets the restaurant; after pickup it targets `delivery_location`. Heartbeats are comments every 15 seconds.

### Payment webhook

The mock webhook body is `{ "id":"EVENT_ID", "type":"payment.succeeded", "data":{"order_id":"ORDER_UUID","amount":425.5} }`. Sign the exact raw JSON bytes as HMAC-SHA256 of `<unix-seconds>.<raw-body>` using `PAYMENT_WEBHOOK_SECRET`, then send `t=<seconds>,v1=<lowercase-hex>` in `X-Signature`.

```bash
BODY='{"id":"evt-001","type":"payment.succeeded","data":{"order_id":"ORDER_UUID","amount":425.5}}'
TS=$(date +%s)
SIG=$(printf '%s' "$TS.$BODY" | openssl dgst -sha256 -hmac 'whsec_aiopen_r2_test' -hex | sed 's/^.* //')
curl -X POST "$BASE/api/payments/webhook" \
  -H 'content-type: application/json' -H "X-Signature: t=$TS,v1=$SIG" -d "$BODY"
```

The example secret is for local/mock use. The webhook accepts only `payment.succeeded`, checks the order's INR total, rejects timestamps outside five minutes, and records event IDs so replays are reported as duplicates.

### Customer support and admin delay reasons

```bash
curl -X POST "$BASE/api/support/ask" \
  -H "Authorization: Bearer $CUSTOMER_TOKEN" -H 'content-type: application/json' \
  -d '{"question":"Where is my order?"}'

curl "$BASE/api/admin/delay-reasons" -H "Authorization: Bearer $ADMIN_TOKEN"
```

Support is customer-only. With `ANTHROPIC_API_KEY` and `SUPPORT_MODEL`, it runs the configured model and tools; without them, it returns a deterministic order-record fallback. The admin endpoint returns orders with a persisted delay reason.

## Implemented assumptions

- Order totals and webhook amounts use INR (`numeric(12,2)` in PostgreSQL).
- ETA uses straight-line Haversine distance at 20 km/h and rounds up to whole seconds.
- Dispatch searches within 5 km, offers to the nearest eligible online rider, and expires an offer after 30 seconds. If none is eligible, the job retries after 5 seconds.
- Riders are considered online when last-seen is no more than 60 seconds old.
- Customer/admin cancellation is allowed from `PLACED`, `ACCEPTED`, and `READY`; cancellation after pickup and all other invalid transitions fail with 409.
- Support tool names are `list_customer_orders`, `get_customer_order`, and `classify_delay_reason`; order-specific tools scope queries to the authenticated customer. `delivery_location` is optional.
- Mock webhook secret in `.env.example`: `whsec_aiopen_r2_test`.

## Feature status

“Done” here means the named test file exercises the feature. Simulator-only evidence is named explicitly. These statuses describe repository test coverage, not an external audit.

| Milestone | Status | Evidence |
|---|---|---|
| M1 Foundation, health, docs | Done | `tests/foundation.test.ts` |
| M2 Auth and eval actors | Done | `tests/auth.integration.test.ts`, `tests/eval.integration.test.ts` |
| M3 Orders, idempotency, status, payment webhook | Done | `tests/orders.integration.test.ts` |
| M4 Rider location and offers / assignment safety | Done | `tests/rider_locations.integration.test.ts` |
| M5 Live tracking and ETA | Done | `tests/rider_locations.integration.test.ts` |
| M6 Support tools and delay classification | Done | `tests/orders.integration.test.ts` |
| M7 Load simulation | Done by simulator evidence reported below; no saved simulator result file found | `scripts/simulate.ts` |
| G1 | Not verified from repository evidence | No corresponding test or explicit simulator assertion identified |
| G2 | Not verified from repository evidence | No corresponding test or explicit simulator assertion identified |

## Simulator measurements

Reported measurements supplied for this project: local 300/300 orders delivered; live 300/300 delivered, 0 orders with two riders, 0 riders above capacity, median ready-to-assignment 1,291 ms, elapsed 136.6 s. The checked-in simulator reports these fields, but I could not find a saved result artifact in the repository to independently verify these exact runs.

## Known limitations

- The deployed setup is described as using a Redis Cloud free plan with 100 operations/second, no TLS, and no persistence; these provider-plan details are supplied operational context and are not established by the source tree.
- The service is intended to run as a single Railway replica. Replica count is deployment configuration, not verified from code in this repository.
- Bonus features beyond M1–M7, G1, and G2 are not identified in source/config here; feature-specific bonus status is therefore unverified.
- BullMQ dispatch is at least once; job processing and state changes can race and must remain guarded by database conditions.

## AI usage log

I used a coding agent for the code and an AI assistant for planning and debugging. I reviewed and tested the code. The simulator exposed real bugs during development: a wrong column name, an empty JSON body, and a JWT crash.
