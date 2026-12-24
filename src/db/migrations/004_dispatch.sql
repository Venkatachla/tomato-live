CREATE TABLE IF NOT EXISTS dispatch_offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rider_id uuid NOT NULL REFERENCES users(id),
  state text NOT NULL CHECK (state IN ('PENDING','ACCEPTED','EXPIRED','DECLINED')) DEFAULT 'PENDING',
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(order_id, rider_id)
);
CREATE INDEX IF NOT EXISTS dispatch_offers_rider_pending ON dispatch_offers(rider_id,state,expires_at);
