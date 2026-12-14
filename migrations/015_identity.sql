-- Old accounts.verification and decisions are historical only. No inherited permissions.
ALTER TABLE accounts ADD COLUMN can_identity boolean NOT NULL DEFAULT false;
CREATE FUNCTION identity_now() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$ SELECT clock_timestamp() $$;
CREATE TABLE identity_documents(
 id uuid PRIMARY KEY,
 owner_id uuid NOT NULL REFERENCES accounts,
 kind text NOT NULL CHECK(kind IN ('identity','license')),
 revision integer NOT NULL CHECK(revision>0),
 attempt uuid NOT NULL,
 fingerprint bytea NOT NULL,
 encrypted bytea NOT NULL CHECK(octet_length(encrypted) BETWEEN 29 AND 4194332),
 submitted_at timestamptz NOT NULL DEFAULT identity_now(),
 UNIQUE(owner_id,kind,revision), UNIQUE(owner_id,attempt)
);
CREATE TABLE identity_audit(
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 document_id uuid NOT NULL REFERENCES identity_documents,
 actor uuid NOT NULL REFERENCES accounts,
 action text NOT NULL CHECK(action IN ('submit','inspect','approve','reject','revoke')),
 reason text NOT NULL CHECK(reason IN ('upload','review','owner','matched','unclear','mismatch','invalid','withdrawn')),
 valid_until date,
 happened_at timestamptz NOT NULL DEFAULT identity_now(),
 CHECK((action='approve')=(valid_until IS NOT NULL))
);
CREATE INDEX identity_access ON identity_audit(document_id,actor,action);
CREATE UNIQUE INDEX identity_ruling ON identity_audit(document_id) WHERE action IN ('approve','reject');
CREATE UNIQUE INDEX identity_revocation ON identity_audit(document_id) WHERE action='revoke';
CREATE FUNCTION preserve_identity() RETURNS trigger LANGUAGE plpgsql AS $$
 BEGIN RAISE EXCEPTION 'Immutable identity history'; END $$;
CREATE TRIGGER preserve_images BEFORE UPDATE OR DELETE OR TRUNCATE ON identity_documents
 FOR EACH STATEMENT EXECUTE FUNCTION preserve_identity();
CREATE TRIGGER preserve_reviews BEFORE UPDATE OR DELETE OR TRUNCATE ON identity_audit
 FOR EACH STATEMENT EXECUTE FUNCTION preserve_identity();

-- A pending renewal does not invalidate an unexpired approval. Never fall back to
-- an earlier approval if a newer approved version expires or is revoked.
CREATE VIEW identity_cases AS
 WITH versions AS (
  SELECT d.id,d.owner_id,d.kind,d.revision,d.submitted_at,r.action,r.valid_until,
    coalesce(v.reason,r.reason) reason,coalesce(v.happened_at,r.happened_at) decided_at,
    v.id IS NOT NULL revoked,
    max(d.revision) OVER w AS latest,
    max(d.revision) FILTER(WHERE r.action='approve') OVER w AS approved
  FROM identity_documents d
  LEFT JOIN identity_audit r ON r.document_id=d.id AND r.action IN ('approve','reject')
  LEFT JOIN identity_audit v ON v.document_id=d.id AND v.action='revoke'
  WINDOW w AS (PARTITION BY d.owner_id,d.kind)
 )
 SELECT *, CASE
 WHEN revoked THEN 'revoked'
 WHEN action='reject' THEN 'rejected'
 WHEN action='approve' AND revision=approved THEN
    CASE WHEN valid_until >= (identity_now() AT TIME ZONE 'Africa/Cairo')::date THEN 'verified' ELSE 'expired' END
 WHEN action IS NULL AND revision=latest THEN 'pending'
 ELSE 'superseded' END AS state
 FROM versions;

CREATE FUNCTION identity_status(subject uuid) RETURNS text LANGUAGE sql VOLATILE AS $$
 SELECT coalesce((SELECT CASE WHEN state IN ('verified','pending','rejected') THEN state ELSE 'unverified' END
 FROM identity_cases WHERE owner_id=subject AND kind='identity'
 ORDER BY (state='verified') DESC,revision DESC LIMIT 1),'unverified')
$$;
CREATE OR REPLACE VIEW driver_trust AS
 SELECT a.id,s.reviewers,s.mean,p.minimum,p.reviewers AS required,
 CASE WHEN (SELECT count(*) FROM orders o WHERE o.driver_id=a.id AND o.status='completed')>=p.services THEN p.services END AS experience,
 p.identity AND identity_status(a.id)='verified' AS verified
 FROM accounts a CROSS JOIN (SELECT * FROM trust_policy ORDER BY version DESC LIMIT 1) p
 LEFT JOIN rating_summary s ON s.target_id=a.id AND s.target_role='driver'
 WHERE a.driver_status IS NOT NULL;
