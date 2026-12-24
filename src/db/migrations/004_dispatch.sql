ALTER TABLE riders ADD COLUMN IF NOT EXISTS active_count integer NOT NULL DEFAULT 0;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='riders_active_count_capacity_check') THEN
    ALTER TABLE riders ADD CONSTRAINT riders_active_count_capacity_check CHECK (active_count >= 0 AND active_count <= capacity);
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS dispatch_offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rider_id uuid NOT NULL REFERENCES riders(user_id) ON DELETE CASCADE,
  status text NOT NULL CHECK (status IN ('PENDING','ACCEPTED','EXPIRED')) DEFAULT 'PENDING',
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS dispatch_offers_one_accepted_per_order ON dispatch_offers(order_id) WHERE status='ACCEPTED';
CREATE INDEX IF NOT EXISTS dispatch_offers_rider_status ON dispatch_offers(rider_id,status);
