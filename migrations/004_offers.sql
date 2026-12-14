ALTER TABLE accounts
 ADD COLUMN available boolean NOT NULL DEFAULT false,
 ADD COLUMN home_village uuid REFERENCES villages,
 ADD COLUMN temporary_village uuid REFERENCES villages,
 ADD COLUMN temporary_until timestamptz,
 ADD CHECK ((temporary_until IS NULL) = (temporary_village IS NULL)),
 ADD CHECK (NOT available OR (driver_status IS NOT DISTINCT FROM 'approved' AND NOT suspended));

UPDATE accounts a SET home_village=v.id FROM villages v
 WHERE a.profile->>'village'=v.name AND a.driver_status IN ('approved','suspended');

-- Each quote is a new version. A stale screen can only refer to the old UUID.
CREATE TABLE offers (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 order_id integer NOT NULL REFERENCES orders,
 driver_id uuid NOT NULL REFERENCES accounts,
 price_piasters integer NOT NULL CHECK (price_piasters BETWEEN 100 AND 10000000),
 eta integer NOT NULL CHECK (eta BETWEEN 1 AND 180),
 issued_at timestamptz NOT NULL,
 expires_at timestamptz NOT NULL CHECK (expires_at>issued_at),
 status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','replaced','closed','selected')),
 UNIQUE (id,order_id,driver_id,price_piasters)
);
CREATE UNIQUE INDEX one_quote ON offers(order_id,driver_id) WHERE status='active';
CREATE UNIQUE INDEX one_winner ON offers(order_id) WHERE status='selected';
CREATE INDEX offers_driver ON offers(driver_id,issued_at DESC);
CREATE INDEX open_origins ON orders(origin,id DESC) WHERE status='awaiting_offers';

-- An assigned order is itself the driver's commitment.
ALTER TABLE orders DROP CONSTRAINT orders_status_check,
 ADD COLUMN driver_id uuid REFERENCES accounts,
 ADD COLUMN driver_contact jsonb,
 ADD COLUMN offer_id uuid,
 ADD COLUMN agreed_piasters integer,
 ADD COLUMN confirmed_at timestamptz,
 ADD COLUMN arrival_at timestamptz,
 ADD COLUMN busy_from timestamptz,
 ADD COLUMN busy_until timestamptz,
 ADD FOREIGN KEY (offer_id,id,driver_id,agreed_piasters)
   REFERENCES offers(id,order_id,driver_id,price_piasters),
 ADD CHECK (driver_id<>owner_id),
 ADD CHECK (
   (status='awaiting_offers' AND driver_contact IS NULL AND num_nonnulls(driver_id,offer_id,agreed_piasters,confirmed_at,arrival_at,busy_from,busy_until)=0)
   OR (status='assigned' AND driver_contact IS NOT NULL AND num_nonnulls(driver_id,offer_id,agreed_piasters,confirmed_at,arrival_at,busy_from,busy_until)=7
      AND busy_from>=confirmed_at AND arrival_at>busy_from AND busy_until>arrival_at)
 );
CREATE UNIQUE INDEX one_immediate ON orders(driver_id) WHERE status='assigned' AND scheduled_at IS NULL;
CREATE INDEX driver_calendar ON orders(driver_id,busy_until) WHERE status='assigned';
