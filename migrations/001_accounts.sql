CREATE TABLE accounts (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 phone text UNIQUE NOT NULL CHECK (phone ~ '^01[0125][0-9]{8}$'),
 name text NOT NULL,
 password_hash text NOT NULL,
 role text NOT NULL DEFAULT 'customer' CHECK(role IN ('customer','admin')),
 suspended boolean NOT NULL DEFAULT false,
 verification text NOT NULL DEFAULT 'unverified' CHECK(verification IN ('unverified','pending','verified','needs-info','rejected')),
 verification_note text,
 driver_status text CHECK(driver_status IN ('waiting','reviewing','approved','needs-info','rejected','suspended')),
 profile jsonb,
 change_request jsonb,
 review_note text,
 version integer NOT NULL DEFAULT 0,
 CHECK ((profile IS NULL) = (driver_status IS NULL)),
 CHECK (role='customer' OR driver_status IS NULL)
);
CREATE TABLE sessions (
 digest text PRIMARY KEY,
 account_id uuid NOT NULL REFERENCES accounts,
 expires timestamptz NOT NULL DEFAULT now()+interval '7 days'
);
CREATE INDEX sessions_owner ON sessions(account_id);
CREATE INDEX sessions_expiry ON sessions(expires);
CREATE TABLE challenges (
 phone text NOT NULL, purpose text NOT NULL CHECK(purpose IN ('register','reset')),
 digest text NOT NULL, attempts int NOT NULL DEFAULT 0,
 issued timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(phone,purpose)
);
CREATE TABLE decisions (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 actor uuid NOT NULL REFERENCES accounts, target uuid NOT NULL REFERENCES accounts,
 action text NOT NULL, reason text NOT NULL, created timestamptz NOT NULL DEFAULT now()
);
