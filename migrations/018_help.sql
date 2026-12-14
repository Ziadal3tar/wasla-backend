-- Every publication is a new immutable revision. Only the public fields are served to visitors.
CREATE TABLE help_revisions (
 version integer PRIMARY KEY CHECK(version>0),
 actor uuid NOT NULL REFERENCES accounts,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 reason text NOT NULL CHECK(length(reason) BETWEEN 1 AND 300),
 content jsonb NOT NULL
);
CREATE FUNCTION preserve_publications() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'immutable publication'; END $$;
CREATE TRIGGER preserve_publications BEFORE UPDATE OR DELETE OR TRUNCATE ON help_revisions
FOR EACH STATEMENT EXECUTE FUNCTION preserve_publications();
