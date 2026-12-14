-- No evidence of phone ownership can be inferred from legacy signups or identity reviews.
ALTER TABLE accounts
  ADD COLUMN phone_verified boolean NOT NULL DEFAULT false,
  ADD COLUMN recovery_hash text,
  ADD CONSTRAINT customer_recovery_only CHECK (role = 'customer' OR recovery_hash IS NULL);
