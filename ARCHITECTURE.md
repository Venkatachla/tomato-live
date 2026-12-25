# Tomato Live architecture

## Runtime and deployment shape

The API is a Fastify process that registers JWT, OpenAPI at `/docs`, and routes for auth, eval, orders, payments, riders, tracking, and support. Startup creates a PostgreSQL pool, a Redis connection, a Redis subscriber, a BullMQ `dispatch` queue, and a worker in the same process. The health route probes PostgreSQL and Redis.

```mermaid
flowchart LR
  Client[Clients] -->|HTTP / JSON| API[Fastify HTTP API<br/>Railway service]
  Client -->|SSE /orders/:id/track| API
  API --> PG[(PostgreSQL<br/>Railway database)]
  API --> RC[(Redis Cloud)]
  API -->|GEOADD + ZADD| GEO[Redis GEO + last-seen sorted set]
  API -->|publish order events| PubSub[Redis pub/sub]
  API --> Q[BullMQ dispatch queue<br/>Redis-backed]
  Q --> W[Dispatch worker<br/>in API process]
  W --> PG
  W --> GEO
  PubSub --> Sub[Redis subscriber]
  Sub -->|SSE status/location| API
```

Redis data and BullMQ share the configured Redis service. PostgreSQL is the durable source for users, orders, payments, offers, and status history. Redis is used for rider coordinates, last-seen timestamps, and live events. Deployment-specific service names and replica counts are not encoded in this source tree.

## PostgreSQL model

These are the tables and constraints created or altered by `src/db/migrations/001_users.sql` through `006_order_delay_reason.sql`.

| Table | Important columns and constraints |
|---|---|
| `users` | `id uuid` primary key (generated), unique non-null `email`, `password_hash`, `role` constrained to `customer`, `restaurant`, `rider`, `admin`, `created_at`. |
| `restaurants` | `user_id` primary key and FK to `users` with cascade delete; required `location_lat` / `location_lng` with geographic range checks. No restaurant name or availability column. |
| `riders` | `user_id` primary key and FK to `users` with cascade delete; positive `capacity`; valid `location_lat` / `location_lng`; `active_count` defaults to zero and is constrained by `0 <= active_count <= capacity`. Constraint name: `riders_active_count_capacity_check`. |
| `orders` | Generated UUID `id`; customer and restaurant FKs; nullable `rider_id` FK; constrained status (`PLACED`, `ACCEPTED`, `READY`, `PICKED_UP`, `DELIVERED`, `CANCELLED`); positive `numeric(12,2)` `total`; `currency` defaults to and is constrained to `INR`; `request_hash`, `idempotency_key`, `created_at`; unique `(customer_id,idempotency_key)`. Migration 005 adds nullable `delivery_lat` and `delivery_lng`, constrained to both null or both valid coordinates. Migration 006 adds nullable `delay_reason`. |
| `payments` | Generated UUID; order FK with cascade delete; status constrained to `PENDING`, `SUCCEEDED`, `FAILED`; unique `order_id`. |
| `payment_events` | `event_id` text primary key; order FK with cascade delete; `event_type`; `received_at`. The primary key gives webhook event idempotency. |
| `order_status_history` | Bigserial `id` primary key; order FK with cascade delete; nullable `from_status`, required `to_status`, actor FK to user, nullable `reason`, `created_at`. |
| `dispatch_offers` | Generated UUID; order FK and rider FK (rider references `riders.user_id`); status constrained to `PENDING`, `ACCEPTED`, `EXPIRED`, default `PENDING`; required `expires_at`, `created_at`. Partial unique index `dispatch_offers_one_accepted_per_order` on `order_id WHERE status='ACCEPTED'`; index `dispatch_offers_rider_status` on `(rider_id,status)`. |

`001_users.sql` also creates the `pgcrypto` extension used for UUID defaults. `003_payment_events.sql` repeats an `IF NOT EXISTS` creation for `payment_events` and adds the unique payments order index; these are idempotent migrations.

## Order state and cancellation

```mermaid
stateDiagram-v2
  [*] --> PLACED
  PLACED --> ACCEPTED: restaurant; successful payment required
  ACCEPTED --> READY: restaurant
  READY --> PICKED_UP: assigned rider
  PICKED_UP --> DELIVERED: assigned rider
  PLACED --> CANCELLED: owning customer or admin
  ACCEPTED --> CANCELLED: owning customer or admin
  READY --> CANCELLED: owning customer or admin
```

Status updates lock the order row (`FOR UPDATE`) and validate the transition and actor. Customers can cancel only their own orders; admins can cancel any order. Both can cancel before pickup (`PLACED`, `ACCEPTED`, or `READY`). No cancellation is permitted from `PICKED_UP`; restaurants and riders cannot cancel. Successful delivery or allowed cancellation decrements rider `active_count` when the order has a rider. Every successful transition is written to `order_status_history`.

## Dispatch and assignment safety

1. A restaurant transition to `READY` commits the status and then enqueues a `dispatch` job with attempt zero.
2. The worker loads the order's restaurant coordinates only if the order has no rider and is not cancelled.
3. It runs Redis `GEOSEARCH` within 5,000 metres, nearest first, capped at ten candidates. It pipelines last-seen reads, then considers riders online when the timestamp is in the past and at most 60 seconds old.
4. PostgreSQL filters candidates to riders with `active_count < capacity` and no existing offer for that rider/order. The nearest eligible rider is selected.
5. The worker inserts a `PENDING` offer expiring at `now() + 30 seconds` and enqueues an `offer-expiry` job delayed by 30 seconds.
6. If no eligible rider exists, it queues another dispatch attempt after 5 seconds. When the expiry job runs, it conditionally marks a still-pending expired offer `EXPIRED` and enqueues another dispatch job.
7. The assigned rider accepts via the API. The response is successful only if the offer and order assignment and rider capacity updates all succeed.

Offer acceptance uses **three conditional updates in one PostgreSQL transaction**:

1. `dispatch_offers`: set `ACCEPTED` only where this offer belongs to the rider, is `PENDING`, and `expires_at > now()`.
2. `orders`: set `rider_id` only where the order's `rider_id IS NULL`.
3. `riders`: increment `active_count` only where `active_count < capacity`.

Any failed condition rolls the transaction back. The partial unique accepted-offer index is a final database safety net against two accepted offers for one order. PostgreSQL unique violation `23505` and deadlock/serialization codes `40P01` / `40001` are mapped to 409 conflict responses. Late acceptance fails the first update because `expires_at > now()` is false and returns 409. The offers list also hides offers whose expiry has passed, even before the expiry worker updates their state.

## Rider location, ETA, and SSE

`POST /api/riders/:id/location` authenticates that the caller is the rider named in the path. Each ping uses one Redis pipeline containing `GEOADD riders:geo` and `ZADD riders:lastseen`; the location handler does not write rider location to PostgreSQL. The last-seen sorted set is checked for online state at 60 seconds.

The handler publishes a location event for an active `READY` or `PICKED_UP` order. `GET /api/orders/:id/track` accepts bearer auth or a `token` query parameter, verifies order access, sends an initial `status` event and, if Redis has a position, an initial `location` event. It subscribes to `order:<id>` and forwards status/location pub/sub messages as SSE, with 15-second comment heartbeats. Before pickup, the ETA destination is the restaurant; after pickup, it is the optional delivery coordinate. ETA is straight-line Haversine distance divided by 20 km/h and rounded upward; missing delivery coordinates produce null ETA after pickup.

## Payment webhook security

`POST /api/payments/webhook` preserves the raw JSON request bytes. `X-Signature` must be `t=<unix-seconds>,v1=<hex>`. The expected digest is HMAC-SHA256 over the timestamp, a dot, and the exact raw body, keyed by `PAYMENT_WEBHOOK_SECRET`. The timestamp must be within 300 seconds. The signature bytes are compared with Node's constant-time `timingSafeEqual` after length validation.

Only `payment.succeeded` with `id`, UUID `data.order_id`, and positive numeric `data.amount` is accepted. In a transaction the endpoint inserts the event ID with `ON CONFLICT DO NOTHING`, locks the order, checks exact amount equality and INR currency, and upserts one `SUCCEEDED` payment per order. A repeated event ID returns `{received:true,duplicate:true}`. A body whose amount differs from the order total returns 409 and rolls back the event insert.

## AI support

`POST /api/support/ask` is restricted to customer tokens. When both `ANTHROPIC_API_KEY` and `SUPPORT_MODEL` exist, the service calls Anthropic's messages API and handles tool-use responses for at most five iterations. The available tools are:

- `list_customer_orders`: up to 20 recent orders for the authenticated customer.
- `get_customer_order`: order details, status history, rider location, ETA, and delay reason, only if the order belongs to the authenticated customer.
- `classify_delay_reason`: computes facts and persists a rule-based delay reason, only for an owned order.

When credentials are absent, the provider call fails, or the loop reaches its iteration limit, the fallback returns deterministic order records. Tool order lookups enforce customer scope in SQL; the model is instructed to answer from tool results.

## Failure cases and trade-offs

- **At-least-once queue execution:** BullMQ may retry jobs. Expiry changes are conditional, offers are database records, and assignment acceptance uses conditional updates and constraints. A repeated dispatch job can still do redundant candidate work; job IDs reduce some duplicate enqueueing but do not make Redis and PostgreSQL one transaction.
- **Redis outage:** health reports Redis failure, and location, dispatch candidate lookup, pub/sub tracking, and support location/online facts can fail or become unavailable. Durable order state remains in PostgreSQL, but live location and pub/sub events are not persisted there.
- **PostgreSQL outage:** order, auth, webhook, offer, and assignment operations cannot use their source of truth. The API health endpoint probes both dependencies.
- **Redis capacity and durability:** the provided operational notes identify a Redis Cloud free plan with 100 operations/second, no TLS, and no persistence. These are deployment details, not properties verified by application code. GEO and pub/sub traffic may contend with BullMQ traffic on the same Redis service.
- **Single process / replica assumptions:** the API constructs the BullMQ worker inside the web process. A single replica avoids multiple worker instances in the described deployment, but replica count is deployment configuration and was not confirmed from repository files. Multiple replicas would create multiple workers and subscribers; database assignment guards remain necessary.
- **Dispatch radius and retries:** the 5 km radius and 5-second retry are fixed in the current worker configuration. Jobs can continue retrying while no eligible rider exists; no explicit maximum retry count is set in the dispatch payload logic.
- **SSE delivery:** SSE is a live Redis pub/sub stream without a durable event cursor. Reconnecting clients receive current status and current GEO position, not historical missed pub/sub events; status history is available through the support tool, not the tracking stream.
- **Location and ETA:** GEO coordinates and last-seen are ephemeral Redis values. Straight-line distance at fixed 20 km/h does not model roads, traffic, or rider intent.
