-- Replaceable in an isolated test database only.
CREATE FUNCTION share_now() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$ SELECT clock_timestamp() $$;
CREATE TABLE order_shares (
 order_id integer PRIMARY KEY REFERENCES orders,
 digest bytea NOT NULL UNIQUE CHECK(octet_length(digest)=32),
 expires_at timestamptz NOT NULL
);
CREATE TABLE trust_policy (
 version integer PRIMARY KEY,
 minutes integer NOT NULL CHECK(minutes BETWEEN 1 AND 1440),
 services integer NOT NULL CHECK(services BETWEEN 1 AND 100000),
 reviewers integer NOT NULL CHECK(reviewers BETWEEN 2 AND 1000),
 minimum integer NOT NULL CHECK(minimum BETWEEN 10 AND 50),
 identity boolean NOT NULL,
 actor uuid REFERENCES accounts,
 changed_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO trust_policy(version,minutes,services,reviewers,minimum,identity) VALUES(1,60,10,5,45,true);

CREATE INDEX driver_completed ON orders(driver_id) WHERE status='completed';
CREATE VIEW driver_trust AS
 SELECT a.id,s.reviewers,s.mean,p.minimum,p.reviewers AS required,
 CASE WHEN (SELECT count(*) FROM orders o WHERE o.driver_id=a.id AND o.status='completed')>=p.services THEN p.services END AS experience,
 p.identity AND a.verification='verified' AND EXISTS(
   SELECT FROM decisions d JOIN accounts actor ON actor.id=d.actor
   WHERE d.target=a.id AND d.action='verification:verified' AND actor.role='admin'
 ) AS verified
 FROM accounts a CROSS JOIN (SELECT * FROM trust_policy ORDER BY version DESC LIMIT 1) p
 LEFT JOIN rating_summary s ON s.target_id=a.id AND s.target_role='driver'
 WHERE a.driver_status IS NOT NULL;
