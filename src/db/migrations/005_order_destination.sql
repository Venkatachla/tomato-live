ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_lat double precision;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_lng double precision;
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_delivery_coordinates_check;
ALTER TABLE orders ADD CONSTRAINT orders_delivery_coordinates_check CHECK (
  (delivery_lat IS NULL AND delivery_lng IS NULL) OR
  (delivery_lat BETWEEN -90 AND 90 AND delivery_lng BETWEEN -180 AND 180)
);
