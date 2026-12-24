CREATE UNIQUE INDEX IF NOT EXISTS payments_order_id_unique ON payments(order_id);
CREATE TABLE IF NOT EXISTS payment_events (
  event_id text PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  event_type text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);
