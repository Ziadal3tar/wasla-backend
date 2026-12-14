-- An order may close before any commitment exists. Keep the assigned branch intact.
ALTER TABLE orders DROP CONSTRAINT assignment_shape,
 ADD CONSTRAINT assignment_shape CHECK (
   (status IN ('awaiting_offers','cancelled') AND driver_contact IS NULL
      AND num_nonnulls(driver_id,offer_id,agreed_piasters,confirmed_at,arrival_at,busy_from,busy_until)=0)
   OR (status IN ('assigned','completed','cancelled') AND driver_contact IS NOT NULL
      AND num_nonnulls(driver_id,offer_id,agreed_piasters,confirmed_at,arrival_at,busy_from,busy_until)=7
      AND busy_from>=confirmed_at AND arrival_at>busy_from AND busy_until>arrival_at)
 );
