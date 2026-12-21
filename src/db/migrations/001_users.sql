CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  role text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS riders (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  capacity integer NOT NULL CHECK (capacity > 0),
  location_lat double precision NOT NULL CHECK (location_lat BETWEEN -90 AND 90),
  location_lng double precision NOT NULL CHECK (location_lng BETWEEN -180 AND 180)
);
CREATE TABLE IF NOT EXISTS restaurants (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  location_lat double precision NOT NULL CHECK (location_lat BETWEEN -90 AND 90),
  location_lng double precision NOT NULL CHECK (location_lng BETWEEN -180 AND 180)
);
