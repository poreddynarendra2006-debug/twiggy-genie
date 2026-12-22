-- Twiggy schema. Idempotent: safe to run on every boot.

CREATE TABLE IF NOT EXISTS restaurants (
  id                 TEXT PRIMARY KEY,            -- R001..R120, kept from the dataset
  name               TEXT NOT NULL,
  city               TEXT NOT NULL,
  cuisine            TEXT NOT NULL,
  description_raw    TEXT NOT NULL,               -- exactly as supplied (may contain injections)
  description_safe   TEXT NOT NULL,               -- what we ever show to an LLM
  injection_flagged  BOOLEAN NOT NULL DEFAULT FALSE,
  lat                DOUBLE PRECISION NOT NULL,
  lng                DOUBLE PRECISION NOT NULL,
  rating             REAL NOT NULL,
  open_hours         TEXT NOT NULL,
  is_open            BOOLEAN NOT NULL,
  price_band         INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS restaurants_city_idx ON restaurants (city);

CREATE TABLE IF NOT EXISTS dishes (
  id             TEXT PRIMARY KEY,                -- D0001..D3000
  restaurant_id  TEXT NOT NULL REFERENCES restaurants(id),
  name           TEXT NOT NULL,
  veg_type       TEXT NOT NULL CHECK (veg_type IN ('veg', 'egg', 'nonveg')),
  jain_friendly  BOOLEAN NOT NULL,
  spice_level    INTEGER NOT NULL CHECK (spice_level BETWEEN 0 AND 5),  -- dataset uses 0..5 (README says 1..5)
  allergens      TEXT[] NOT NULL DEFAULT '{}',
  price          INTEGER NOT NULL CHECK (price > 0),   -- whole rupees
  prep_minutes   INTEGER NOT NULL,
  rating         REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS dishes_restaurant_idx ON dishes (restaurant_id);

CREATE TABLE IF NOT EXISTS users (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email          TEXT UNIQUE NOT NULL,
  password_hash  TEXT,                            -- NULL for eval users (token-only)
  name           TEXT NOT NULL,
  diet           TEXT NOT NULL CHECK (diet IN ('veg', 'eggetarian', 'jain', 'nonveg')),
  allergens      TEXT[] NOT NULL DEFAULT '{}',
  budget         INTEGER NOT NULL DEFAULT 500 CHECK (budget > 0),
  city           TEXT NOT NULL,
  address_line   TEXT NOT NULL,
  lat            DOUBLE PRECISION NOT NULL,
  lng            DOUBLE PRECISION NOT NULL,
  is_eval        BOOLEAN NOT NULL DEFAULT FALSE,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Opaque bearer tokens. Only the SHA-256 hash is stored, never the token.
CREATE TABLE IF NOT EXISTS api_tokens (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash  TEXT UNIQUE NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('session', 'mcp', 'eval')),
  label       TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at  TIMESTAMPTZ,
  revoked_at  TIMESTAMPTZ
);

-- One cart per user, from one restaurant at a time. `version` bumps on every change,
-- so a confirmation id can prove the cart has not changed since preview_order.
CREATE TABLE IF NOT EXISTS carts (
  user_id        UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id  TEXT REFERENCES restaurants(id),
  version        INTEGER NOT NULL DEFAULT 0,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS cart_items (
  user_id   UUID NOT NULL REFERENCES carts(user_id) ON DELETE CASCADE,
  dish_id   TEXT NOT NULL REFERENCES dishes(id),
  quantity  INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 50),
  added_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, dish_id)
);

-- Issued by preview_order, consumed exactly once by place_order.
CREATE TABLE IF NOT EXISTS order_confirmations (
  id                 TEXT PRIMARY KEY,
  user_id            UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id      TEXT NOT NULL REFERENCES restaurants(id),
  cart_version       INTEGER NOT NULL,
  items              JSONB NOT NULL,
  total              INTEGER NOT NULL,
  eta_minutes        INTEGER NOT NULL,
  required_acks      TEXT[] NOT NULL DEFAULT '{}',   -- e.g. HIGH_VALUE, OVER_BUDGET
  user_affirmations  INTEGER NOT NULL DEFAULT 0,     -- Genie: explicit "yes" turns seen
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at         TIMESTAMPTZ NOT NULL,
  used_at            TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS confirmations_user_idx ON order_confirmations (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS orders (
  id                 TEXT PRIMARY KEY,
  user_id            UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id      TEXT NOT NULL REFERENCES restaurants(id),
  confirmation_id    TEXT UNIQUE NOT NULL REFERENCES order_confirmations(id),
  items              JSONB NOT NULL,
  total              INTEGER NOT NULL,
  status             TEXT NOT NULL CHECK (status IN
                       ('PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED')),
  delivery_address   JSONB NOT NULL,               -- snapshot of the profile address
  prep_minutes       INTEGER NOT NULL,
  travel_minutes     INTEGER NOT NULL,
  eta_minutes        INTEGER NOT NULL,
  placed_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS orders_user_idx ON orders (user_id, placed_at DESC);
CREATE INDEX IF NOT EXISTS orders_active_idx ON orders (status) WHERE status NOT IN ('DELIVERED', 'CANCELLED');

CREATE TABLE IF NOT EXISTS order_events (
  id        BIGSERIAL PRIMARY KEY,
  order_id  TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status    TEXT NOT NULL,
  at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_events_order_idx ON order_events (order_id, id);

-- One Genie conversation per user, kept on the server so the client cannot
-- forge an earlier preview. `messages` is JSON (not JSONB) to keep key order.
CREATE TABLE IF NOT EXISTS chats (
  user_id                  UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  messages                 JSON NOT NULL DEFAULT '[]',
  pending_confirmation_id  TEXT REFERENCES order_confirmations(id),   -- preview shown in the last turn
  restrictions             JSONB NOT NULL DEFAULT '{"allergens":[]}', -- limits stated in this chat
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT now()
);
