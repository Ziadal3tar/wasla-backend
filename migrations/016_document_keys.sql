-- Existing ciphertext and AAD are v1. No rewrite of immutable evidence.
ALTER TABLE identity_documents ADD COLUMN key_version integer NOT NULL DEFAULT 1
 CHECK (key_version BETWEEN 1 AND 999999);
