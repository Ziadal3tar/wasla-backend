ALTER TABLE accounts ADD COLUMN mfa_key uuid, ADD COLUMN mfa_counter bigint;
ALTER TABLE sessions ADD COLUMN device_id uuid UNIQUE NOT NULL DEFAULT gen_random_uuid(),
 ADD COLUMN issued_at timestamptz DEFAULT now(), ADD COLUMN device text, ADD COLUMN second_factor boolean NOT NULL DEFAULT false;
UPDATE sessions SET issued_at=NULL;
CREATE TABLE access_events(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id uuid NOT NULL REFERENCES accounts,
 action text NOT NULL, happened_at timestamptz NOT NULL DEFAULT clock_timestamp());
CREATE TRIGGER immutable_access BEFORE DELETE OR UPDATE OR TRUNCATE ON access_events FOR EACH STATEMENT EXECUTE FUNCTION preserve_publications();
CREATE INDEX access_actor ON access_events(account_id,happened_at DESC);
