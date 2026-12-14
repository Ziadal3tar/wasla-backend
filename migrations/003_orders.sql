CREATE TABLE regions (
  name text PRIMARY KEY,
  enabled boolean NOT NULL DEFAULT true
);
CREATE TABLE villages (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  name_key text UNIQUE NOT NULL,
  area text NOT NULL REFERENCES regions(name),
  enabled boolean NOT NULL,
  restricted boolean NOT NULL
);
-- A self-edge overrides the default of allowing local trips.
CREATE TABLE corridors (
  origin uuid REFERENCES villages,
  destination uuid REFERENCES villages,
  enabled boolean NOT NULL,
  PRIMARY KEY(origin,destination)
);
CREATE TABLE service_config (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  version integer NOT NULL DEFAULT 0,
  policy jsonb NOT NULL
);
INSERT INTO service_config(policy) VALUES ('{
 "commissionPiasters":{"ride":2000,"parcel":1500,"shopping":2500},
 "enabled":{"ride":true,"parcel":true,"shopping":true},
 "serviceMinutes":{"ride":30,"parcel":40,"shopping":60},
 "freeDays":0,"freeFrom":0,"updatedAt":0,"purchaseMax":10000000,"purchaseVerificationLimit":50000,
 "transferMinutes":15,"latenessMinutes":30,"offerMinutes":15,"directMinutes":20,
 "temporaryVillageMinutes":90,"debtLimit":6000
}');
CREATE TABLE coverage_changes (
 version integer PRIMARY KEY, actor uuid NOT NULL REFERENCES accounts,
 created_at timestamptz NOT NULL DEFAULT now(), change jsonb NOT NULL
);
CREATE TABLE orders (
 id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 owner_id uuid NOT NULL REFERENCES accounts,
 attempt uuid NOT NULL,
 fingerprint text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 scheduled_at timestamptz,
 kind text NOT NULL CHECK(kind IN ('ride','parcel','shopping')),
 status text NOT NULL DEFAULT 'awaiting_offers' CHECK(status='awaiting_offers'),
 origin uuid NOT NULL REFERENCES villages,
 destination uuid NOT NULL REFERENCES villages,
 price_piasters integer NOT NULL CHECK(price_piasters BETWEEN 100 AND 10000000),
 budget_piasters integer CHECK(budget_piasters BETWEEN 100 AND 10000000),
 commission_piasters integer NOT NULL CHECK(commission_piasters>=0),
 details jsonb NOT NULL,
 terms jsonb NOT NULL,
 UNIQUE(owner_id,attempt),
 CHECK((kind='shopping')=(budget_piasters IS NOT NULL)),
 CHECK(details ? 'kind' AND details->>'kind'=kind)
);
CREATE INDEX orders_owner_recent ON orders(owner_id,id DESC);
