-- The dispatch zone (orders.origin) is not necessarily the typed pickup.
-- A free-text destination cannot grant a temporary driver permit.
ALTER TABLE orders ALTER COLUMN destination DROP NOT NULL;
ALTER TABLE saved_addresses
  ALTER COLUMN village_id DROP NOT NULL,
  ADD COLUMN custom_place text,
  ADD CONSTRAINT one_place CHECK (num_nonnulls(village_id,custom_place)=1),
  ADD CONSTRAINT custom_place_size CHECK (length(btrim(custom_place)) BETWEEN 1 AND 150),
  DROP CONSTRAINT saved_addresses_street_check,
  DROP CONSTRAINT saved_addresses_landmark_check,
  ADD CONSTRAINT street_size CHECK (length(street)<=200),
  ADD CONSTRAINT landmark_size CHECK (length(landmark)<=100);
