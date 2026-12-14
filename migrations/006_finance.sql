-- No opening balance or copy of driver_commissions. Each accrual remains its own posting.
CREATE INDEX commissions_by_driver ON driver_commissions(driver_id,accrued_at DESC);
CREATE TABLE collection_methods(
 id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 channel text NOT NULL CHECK(channel IN ('bank','wallet')),
 destination text NOT NULL,
 label text NOT NULL,
 actor uuid REFERENCES accounts,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE settlements(
 id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 driver_id uuid NOT NULL REFERENCES accounts,
 attempt uuid NOT NULL,
 fingerprint text NOT NULL,
 method_id integer NOT NULL REFERENCES collection_methods,
 amount_piasters integer NOT NULL CHECK(amount_piasters>0),
 kind text NOT NULL CHECK(kind IN ('partial','full')),
 reference text,
 proof bytea NOT NULL CHECK(octet_length(proof) BETWEEN 1 AND 4194304),
 submitted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(driver_id,attempt)
);
CREATE INDEX settlements_driver ON settlements(driver_id,id DESC);
-- Approval itself is the payment posting. A rejection never contributes to the statement.
CREATE TABLE settlement_decisions(
 settlement_id integer PRIMARY KEY REFERENCES settlements,
 actor uuid NOT NULL REFERENCES accounts,
 approved boolean NOT NULL,
 reason text NOT NULL CHECK(length(trim(reason))>0),
 destination_key text NOT NULL,
 transfer_key text,
 decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK(approved OR transfer_key IS NULL)
);
CREATE UNIQUE INDEX one_transfer ON settlement_decisions(destination_key,transfer_key)
 WHERE approved AND transfer_key IS NOT NULL;
CREATE TABLE finance_corrections(
 id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 attempt uuid UNIQUE NOT NULL,
 actor uuid NOT NULL REFERENCES accounts,
 commission_id integer REFERENCES driver_commissions(order_id),
 settlement_id integer REFERENCES settlement_decisions,
 amount_piasters integer NOT NULL CHECK(amount_piasters<>0),
 reason text NOT NULL CHECK(length(trim(reason))>0),
 posted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK(num_nonnulls(commission_id,settlement_id)=1)
);

CREATE VIEW finance_entries AS
 SELECT c.driver_id,'commission'::text AS kind,c.order_id AS id,c.accrued_at AS posted_at,
 c.amount_piasters AS amount,o.kind AS service,NULL::uuid AS actor,NULL::text AS reason,
 NULL::int AS commission_id,NULL::int AS settlement_id
 FROM driver_commissions c JOIN orders o ON o.id=c.order_id
 UNION ALL
 SELECT s.driver_id,'payment',s.id,d.decided_at,-s.amount_piasters,NULL,d.actor,d.reason,NULL,NULL
 FROM settlement_decisions d JOIN settlements s ON s.id=d.settlement_id WHERE d.approved
 UNION ALL
 SELECT COALESCE(c.driver_id,s.driver_id),'correction',f.id,f.posted_at,f.amount_piasters,NULL,f.actor,
 f.reason,f.commission_id,f.settlement_id
 FROM finance_corrections f LEFT JOIN driver_commissions c ON f.commission_id=c.order_id
 LEFT JOIN settlements s ON s.id=f.settlement_id;

CREATE VIEW driver_balances AS
 SELECT a.id AS driver_id,
 count(*) FILTER (WHERE e.service='ride') AS rides,
 count(*) FILTER (WHERE e.service='parcel') AS parcels,
 count(*) FILTER (WHERE e.service='shopping') AS shopping,
 coalesce(sum(e.amount) FILTER (WHERE e.kind='commission'),0) AS commissions,
 coalesce(-sum(e.amount) FILTER (WHERE e.kind='payment'),0) AS paid,
 coalesce(sum(e.amount) FILTER (WHERE e.kind='correction'),0) AS corrections,
 coalesce(sum(e.amount),0) AS debt
 FROM accounts a LEFT JOIN finance_entries e ON e.driver_id=a.id
 WHERE a.driver_status IN ('approved','suspended') GROUP BY a.id;

CREATE FUNCTION preserve_finance() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 RAISE EXCEPTION 'Append-only financial history';
END $$;
DO $$
DECLARE relation text;
BEGIN
 FOREACH relation IN ARRAY ARRAY['driver_commissions','settlements','settlement_decisions','collection_methods','finance_corrections']
 LOOP
  EXECUTE format('CREATE TRIGGER preserve_history BEFORE UPDATE OR DELETE OR TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION preserve_finance()',relation);
 END LOOP;
END $$;
CREATE TRIGGER freeze_commission BEFORE UPDATE OF commission_piasters ON orders
 FOR EACH ROW WHEN (NEW.commission_piasters IS DISTINCT FROM OLD.commission_piasters) EXECUTE FUNCTION preserve_finance();
