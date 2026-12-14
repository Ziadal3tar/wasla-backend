CREATE TABLE ratings (
 order_id integer NOT NULL REFERENCES orders(id),
 rater_id uuid NOT NULL REFERENCES accounts(id),
 target_id uuid NOT NULL REFERENCES accounts(id),
 target_role text NOT NULL CHECK (target_role IN ('customer','driver')),
 score smallint NOT NULL CHECK (score BETWEEN 1 AND 5),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(order_id,rater_id),
 UNIQUE(order_id,target_role),
 CHECK(target_id<>rater_id)
);
CREATE INDEX ratings_by_target ON ratings(target_id,target_role,rater_id);
CREATE VIEW rating_summary AS
 SELECT target_id,target_role,count(DISTINCT rater_id)::int AS reviewers,round(avg(score),1)::float8 AS mean
 FROM ratings GROUP BY target_id,target_role;

CREATE TABLE favorites (
 owner_id uuid NOT NULL REFERENCES accounts(id),
 driver_id uuid NOT NULL REFERENCES accounts(id),
 PRIMARY KEY(owner_id,driver_id),
 CHECK(owner_id<>driver_id)
);

ALTER TABLE orders
 ADD COLUMN direct_driver_id uuid REFERENCES accounts(id),
 ADD COLUMN reply_until timestamptz,
 ADD COLUMN direct_state text CHECK (direct_state IN ('waiting','declined','offered','published')),
 ADD CONSTRAINT direct_invitation CHECK (
  num_nonnulls(direct_driver_id,reply_until,direct_state)=0 OR
  (num_nonnulls(direct_driver_id,reply_until,direct_state)=3 AND owner_id<>direct_driver_id AND
   (direct_state='published' OR driver_id IS NULL OR (direct_state='offered' AND driver_id=direct_driver_id)))
 );
