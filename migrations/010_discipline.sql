-- The test sandbox may replace this function inside its own database. No client-controlled time.
CREATE FUNCTION discipline_now() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$ SELECT clock_timestamp() $$;

CREATE TABLE discipline_policies (
 version integer PRIMARY KEY,
 warning_at integer NOT NULL CHECK(warning_at BETWEEN 1 AND 99),
 stop_at integer NOT NULL CHECK(stop_at > warning_at AND stop_at<=100),
 stop_hours integer NOT NULL CHECK(stop_hours BETWEEN 1 AND 8760),
 window_days integer NOT NULL CHECK(window_days BETWEEN 1 AND 3650),
 appeal_hours integer NOT NULL CHECK(appeal_hours BETWEEN 1 AND 720),
 actor uuid REFERENCES accounts,
 reason text NOT NULL,
 issued_at timestamptz NOT NULL DEFAULT discipline_now()
);
INSERT INTO discipline_policies(version,warning_at,stop_at,stop_hours,window_days,appeal_hours,reason)
VALUES (1,2,3,24,90,COALESCE(NULLIF(current_setting('wasla.initial_appeal_hours',true),'')::int,48),'سياسة تجريبية');

-- One initial decision per ticket. Existing appeals consume only the author's own right.
CREATE UNIQUE INDEX one_initial_ruling ON ticket_events(ticket_id) WHERE kind='decide';
CREATE TABLE ticket_appeals (
 decision_id integer NOT NULL REFERENCES ticket_events,
 actor uuid NOT NULL REFERENCES accounts,
 event_id integer NOT NULL UNIQUE REFERENCES ticket_events,
 PRIMARY KEY(decision_id,actor)
);
INSERT INTO ticket_appeals
 SELECT d.id,a.actor,a.id FROM ticket_events a JOIN ticket_events d ON a.ticket_id=d.ticket_id AND d.kind='decide'
 WHERE a.kind='appeal';
CREATE FUNCTION case_settled(t tickets) RETURNS boolean LANGUAGE sql VOLATILE AS $$
 SELECT t.status IN ('decided','final') AND
 (t.appeal_until<=discipline_now() OR
 (SELECT count(*) FROM ticket_appeals a JOIN ticket_events d ON d.id=a.decision_id WHERE d.ticket_id=t.id)=2)
$$;

CREATE TABLE violations (
 id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 target uuid NOT NULL REFERENCES accounts,
 actor uuid NOT NULL REFERENCES accounts,
 scope text NOT NULL CHECK(scope IN ('driver','orders')),
 category text NOT NULL CHECK(category IN ('conduct','safety','delay','cancellation','payment')),
 order_id integer REFERENCES orders,
 ticket_id integer,
 ticket_decision integer UNIQUE REFERENCES ticket_events,
 external_ref text,
 attempt uuid NOT NULL,
 fingerprint text NOT NULL,
 reason text NOT NULL,
 evidence text NOT NULL,
 facts jsonb NOT NULL,
 outcome text NOT NULL CHECK(outcome IN ('proven','excused','unproven')),
 sanction text NOT NULL CHECK(sanction IN ('none','notice','warning','temporary','permanent')),
 occurrence integer NOT NULL,
 policy_version integer NOT NULL REFERENCES discipline_policies,
 starts_at timestamptz NOT NULL,
 ends_at timestamptz,
 appeal_until timestamptz NOT NULL,
 safety_hold boolean NOT NULL,
 UNIQUE(actor,attempt),
 UNIQUE(order_id,target,category),
 UNIQUE(target,external_ref),
 FOREIGN KEY(ticket_id,order_id) REFERENCES tickets(id,order_id),
 CHECK((ticket_id IS NULL)=(ticket_decision IS NULL)),
 CHECK(num_nonnulls(order_id,external_ref)=1),
 CHECK((outcome='proven')=(sanction<>'none')),
 CHECK((sanction='temporary')=(ends_at IS NOT NULL)),
 CHECK(sanction<>'permanent' OR category='safety')
);
CREATE INDEX violation_history ON violations(target,scope,starts_at DESC);
CREATE UNIQUE INDEX violation_per_ticket ON violations(ticket_id) WHERE ticket_id IS NOT NULL;
CREATE TABLE violation_appeals(
 violation_id integer PRIMARY KEY REFERENCES violations,
 actor uuid NOT NULL REFERENCES accounts,
 body text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT discipline_now()
);
CREATE TABLE violation_reviews(
 violation_id integer PRIMARY KEY REFERENCES violation_appeals,
 actor uuid NOT NULL REFERENCES accounts,
 outcome text NOT NULL CHECK(outcome IN ('uphold','lift','warn')),
 reason text NOT NULL,
 reviewed_at timestamptz NOT NULL DEFAULT discipline_now()
);
CREATE TABLE safety_reviews(
 violation_id integer PRIMARY KEY REFERENCES violations,
 actor uuid NOT NULL REFERENCES accounts,
 reason text NOT NULL,
 reviewed_at timestamptz NOT NULL DEFAULT discipline_now()
);
CREATE VIEW active_blocks AS
 SELECT v.id,v.target,v.scope,v.ends_at FROM violations v
 LEFT JOIN violation_reviews r ON r.violation_id=v.id
 WHERE v.sanction IN ('temporary','permanent') AND (r.outcome IS NULL OR r.outcome='uphold')
 AND v.starts_at<=discipline_now() AND (v.ends_at IS NULL OR v.ends_at>discipline_now());
CREATE VIEW safety_holds AS
 SELECT v.order_id,v.id FROM violations v JOIN orders o ON o.id=v.order_id
 WHERE v.safety_hold AND o.status='assigned' AND NOT EXISTS(SELECT FROM safety_reviews r WHERE r.violation_id=v.id);
DO $$
DECLARE relation text;
BEGIN
 FOREACH relation IN ARRAY ARRAY['ticket_appeals','violations','violation_appeals','violation_reviews','safety_reviews','discipline_policies'] LOOP
 EXECUTE format('CREATE TRIGGER preserve_history BEFORE UPDATE OR DELETE OR TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION keep_ticket_history()',relation);
 END LOOP;
END $$;
ALTER TABLE notifications DROP CONSTRAINT notifications_event_check,
 ALTER COLUMN order_id DROP NOT NULL,
 ADD COLUMN violation_id integer REFERENCES violations,
 ADD CHECK(event IN ('assigned','message','arrive','propose','withdraw','approve','reject','complete','caseQuestion','caseDecision','caseFinal','violation','violationReview')),
 ADD CHECK((event IN ('violation','violationReview'))=(violation_id IS NOT NULL)),
 ADD CHECK(order_id IS NOT NULL OR violation_id IS NOT NULL),
 ADD UNIQUE(violation_id,event);
