-- Existing operating permissions remain independent. Reviewing a case needs an explicit grant.
ALTER TABLE accounts ADD COLUMN can_review boolean NOT NULL DEFAULT false,
 ADD COLUMN can_finance boolean NOT NULL DEFAULT true,
 ADD COLUMN can_manage_accounts boolean NOT NULL DEFAULT true;

CREATE TABLE tickets (
 id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 order_id integer NOT NULL REFERENCES orders,
 reporter uuid NOT NULL REFERENCES accounts,
 reason text NOT NULL CHECK(reason IN ('arrival','completion','delivery','custody','service','incident','price','conduct')),
 details text NOT NULL,
 urgent boolean NOT NULL,
 attempt uuid,
 fingerprint text,
 source_version integer,
 status text NOT NULL DEFAULT 'open' CHECK(status IN ('open','waiting','decided','appealed','final')),
 version integer NOT NULL DEFAULT 0,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 appeal_until timestamptz,
 UNIQUE(id,order_id),
 UNIQUE(reporter,attempt),
 UNIQUE(order_id,source_version),
 FOREIGN KEY(order_id,source_version) REFERENCES order_events(order_id,version),
 CHECK((attempt IS NULL)=(source_version IS NOT NULL))
);
CREATE INDEX ticket_owner ON tickets(reporter,id);
CREATE INDEX ticket_queue ON tickets(urgent DESC,updated_at DESC);
CREATE TABLE ticket_files(
 id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 ticket_id integer NOT NULL REFERENCES tickets,
 jpeg bytea NOT NULL CHECK(octet_length(jpeg) BETWEEN 1 AND 4194304)
);
CREATE INDEX ticket_files_parent ON ticket_files(ticket_id);
CREATE TABLE ticket_events(
 id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 ticket_id integer NOT NULL REFERENCES tickets,
 version integer NOT NULL,
 actor uuid NOT NULL REFERENCES accounts,
 attempt uuid NOT NULL,
 fingerprint text NOT NULL,
 kind text NOT NULL CHECK(kind IN ('ask','reply','decide','appeal','final')),
 body text NOT NULL,
 internal_note text,
 plan jsonb,
 happened_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(ticket_id,version),
 UNIQUE(ticket_id,actor,attempt)
);
CREATE TABLE ticket_effects(
 decision_id integer PRIMARY KEY REFERENCES ticket_events,
 actor uuid NOT NULL REFERENCES accounts,
 correction_id integer UNIQUE REFERENCES finance_corrections,
 account_decision_id bigint UNIQUE REFERENCES decisions,
 applied_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK(num_nonnulls(correction_id,account_decision_id)=1)
);
CREATE TABLE ticket_access(
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 actor uuid NOT NULL REFERENCES accounts,
 ticket_id integer NOT NULL,
 order_id integer NOT NULL,
 resource text NOT NULL CHECK(resource IN ('record','messages','image','evidence')),
 resource_id integer,
 purpose text NOT NULL CHECK(purpose IN ('verify_incident','check_agreement','verify_delivery','review_appeal')),
 accessed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY(ticket_id,order_id) REFERENCES tickets(id,order_id)
);
CREATE INDEX access_case ON ticket_access(ticket_id,id);
CREATE FUNCTION keep_ticket_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Append-only case history'; END $$;
DO $$
DECLARE relation text;
BEGIN
 FOREACH relation IN ARRAY ARRAY['ticket_access','ticket_effects','ticket_events','ticket_files'] LOOP
 EXECUTE format('CREATE TRIGGER preserve_history BEFORE UPDATE OR DELETE OR TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION keep_ticket_history()',relation);
 END LOOP;
END $$;

ALTER TABLE notifications DROP CONSTRAINT notifications_event_check,
 ADD COLUMN ticket_id integer REFERENCES tickets,
 ADD CHECK(event IN ('assigned','message','arrive','propose','withdraw','approve','reject','complete','caseQuestion','caseDecision','caseFinal'));

-- Recover only still-pending execution incidents on an upgraded installation.
INSERT INTO tickets(order_id,reporter,reason,details,urgent,source_version,created_at,updated_at)
SELECT o.id,CASE WHEN e.actor='admin' THEN o.owner_id ELSE e.actor_id END,
 CASE e.command->>'action' WHEN 'disputeArrival' THEN 'arrival' WHEN 'disputeCompletion' THEN 'completion'
 WHEN 'failed' THEN 'delivery' ELSE 'custody' END,
 COALESCE(e.command->>'reason','مراجعة التنفيذ'),o.status='assigned',e.version,e.happened_at,e.happened_at
FROM orders o JOIN LATERAL (
 SELECT * FROM order_events WHERE order_id=o.id AND (
 (o.execution->>'arrivalDisputed'='true' AND command->>'action'='disputeArrival') OR
 (o.execution->>'followUp'='completion' AND command->>'action'='disputeCompletion') OR
 (o.execution->>'phase'='review' AND phase='review' AND command->>'action' IN ('failed','cancel')))
 ORDER BY version DESC LIMIT 1
) e ON true;
