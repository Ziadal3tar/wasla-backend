-- Keep the original agreement and planned interval for audit. Only assigned rows reserve time.
ALTER TABLE orders DROP CONSTRAINT orders_check3,
 ADD CONSTRAINT assignment_shape CHECK (
   (status='awaiting_offers' AND driver_contact IS NULL AND num_nonnulls(driver_id,offer_id,agreed_piasters,confirmed_at,arrival_at,busy_from,busy_until)=0)
   OR (status IN ('assigned','completed','cancelled') AND driver_contact IS NOT NULL
      AND num_nonnulls(driver_id,offer_id,agreed_piasters,confirmed_at,arrival_at,busy_from,busy_until)=7
      AND busy_from>=confirmed_at AND arrival_at>busy_from AND busy_until>arrival_at)
 ),
 ADD COLUMN execution jsonb NOT NULL DEFAULT '{"phase":"assigned","version":0}',
 ADD COLUMN released_at timestamptz,
 ADD CHECK ((status IN ('completed','cancelled'))=(released_at IS NOT NULL)),
 ADD CHECK ((status NOT IN ('completed','cancelled')) OR execution->>'phase'=status);

CREATE TABLE order_events (
 order_id integer NOT NULL REFERENCES orders,
 version integer NOT NULL CHECK(version>0),
 actor_id uuid NOT NULL REFERENCES accounts,
 actor text NOT NULL CHECK(actor IN ('driver','customer','admin')),
 happened_at timestamptz NOT NULL,
 command jsonb NOT NULL,
 phase text NOT NULL,
 PRIMARY KEY(order_id,version)
);
CREATE TABLE driver_commissions (
 order_id integer PRIMARY KEY REFERENCES orders,
 driver_id uuid NOT NULL REFERENCES accounts,
 amount_piasters integer NOT NULL CHECK(amount_piasters>=0),
 accrued_at timestamptz NOT NULL,
 event_version integer NOT NULL,
 FOREIGN KEY(order_id,event_version) REFERENCES order_events(order_id,version)
);
ALTER TABLE accounts ADD COLUMN temporary_order_id integer REFERENCES orders;
