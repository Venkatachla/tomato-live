# Architecture

## Current implementation

The foundation is a Fastify application with environment validation, JWT plugin setup, a shared error response, and OpenAPI UI at `/docs`. PostgreSQL, Redis, and BullMQ are planned module dependencies; the application does not yet use them.

## Planned module diagram

```mermaid
flowchart LR
  Client --> API[Fastify API]
  API --> Auth[Auth]
  API --> Orders[Orders]
  API --> Payments[Payments]
  API --> Riders[Riders]
  API --> Tracking[Tracking SSE]
  API --> Support[Support tools]
  Orders --> PG[(PostgreSQL)]
  Payments --> PG
  Riders --> PG
  API --> Redis[(Redis GEO / PubSub)]
  Orders --> Queue[BullMQ dispatch queue]
  Queue --> Worker[Dispatch worker]
  Worker --> PG
  Worker --> Redis
```

## Proposed data model

Names and fields below are design proposals where the prompt did not specify them. Monetary values use integer minor units and currency defaults to USD. Delivery address is proposed as `line1`, `city`, `lat`, and `lng`.

- `users`: `id`, `email`, `password_hash`, `role` (`customer`, `restaurant`, `rider`, `admin`), timestamps.
- `restaurants`: `id`, `user_id` (unique), `name`, `location` (`lat`, `lng`), `is_open`.
- `customers`: `id`, `user_id` (unique), profile fields.
- `riders`: `id`, `user_id` (unique), `capacity`, `active_order_count`, `is_available`.
- `orders`: `id`, `customer_id`, `restaurant_id`, nullable `rider_id`, `status`, `total`, `currency`, `delivery_address` JSON, timestamps.
- `order_items`: `id`, `order_id`, `product_id`, `quantity`, `unit_price`.
- `order_idempotency`: unique `(customer_id, idempotency_key)`, request hash, order ID.
- `payments`: `id`, `order_id`, amount, currency, state, provider reference.
- `payment_events`: provider event ID unique, type, received timestamp.
- `dispatch_offers`: `id`, `order_id`, `rider_id`, state, expiry timestamp, attempt number; one active pending offer per order is enforced transactionally.
- `order_status_history`: order ID, prior/new status, actor ID, reason, timestamp.

## Order state machine

```mermaid
stateDiagram-v2
  [*] --> PLACED
  PLACED --> ACCEPTED: restaurant after payment succeeds
  ACCEPTED --> READY: restaurant
  READY --> PICKED_UP: rider
  PICKED_UP --> DELIVERED: rider
  PLACED --> CANCELLED: customer or admin under cancellation rules
  ACCEPTED --> CANCELLED: permitted actor/rule
  READY --> CANCELLED: permitted actor/rule
```

Cancellation policy details beyond the stated requirement still need a product decision.

## Dispatch and race handling

Dispatch runs in a BullMQ worker. It offers to candidates in sequence and retries when none are available. An accept transaction checks pending state, expiry, unassigned order, and rider capacity while locking or conditionally updating the relevant PostgreSQL rows. The winning transaction assigns the rider and increments capacity; competing accepts fail their conditions. Delivery and permitted cancellation decrement capacity in the same transaction. Offers expire after 30 seconds; expired accepts are rejected and the worker advances the order.

## Location and tracking

Rider location writes update Redis GEO and a last-seen timestamp. A rider is considered offline after 60 seconds without an update. PostgreSQL remains the assignment source of truth. SSE reads status and location updates through Redis pub/sub. Location write volume, Redis retention, and backpressure limits will be measured and tuned during implementation rather than assigned invented performance targets.

## Webhook, failures, and trade-offs

The mock payment webhook will verify HMAC-SHA256 over `<timestamp>.<raw body>` with constant-time comparison, reject stale timestamps, persist event IDs uniquely, and compare the supplied amount with the order amount. Redis and PostgreSQL can temporarily disagree during outages; assignment decisions always consult PostgreSQL. Queue delivery is at least once, so worker jobs must be idempotent. SSE clients may disconnect and reconnect; persisted order state is the recovery source.

## Delay reason classification

Delay reason values are not specified. They will be proposed and documented before the dispatch/tracking implementation rather than silently made part of the API contract.
