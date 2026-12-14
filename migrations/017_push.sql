-- A browser subscription follows a session, never a phone number or a restored account.
CREATE TABLE push_devices (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 session_digest text UNIQUE NOT NULL REFERENCES sessions(digest) ON DELETE CASCADE,
 endpoint_hash text UNIQUE NOT NULL,
 encrypted bytea NOT NULL,
 kinds text[] NOT NULL CHECK(cardinality(kinds)>0)
);
CREATE TABLE push_jobs (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 device_id uuid NOT NULL REFERENCES push_devices ON DELETE CASCADE,
 notice_id integer NOT NULL REFERENCES notifications ON DELETE CASCADE,
 UNIQUE (device_id,notice_id),
 status text NOT NULL DEFAULT 'ready' CHECK(status IN ('ready','sending','sent','skipped','dead')),
 attempts integer NOT NULL DEFAULT 0,
 due_at timestamptz NOT NULL DEFAULT now()+interval '3 seconds',
 displayed_at timestamptz
);
CREATE INDEX push_due ON push_jobs(due_at) WHERE status IN ('ready','sending');
CREATE INDEX push_notice ON push_jobs(notice_id);
