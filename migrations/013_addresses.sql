-- Mutable address book. Orders continue to own their immutable JSON snapshots.
CREATE TABLE saved_addresses (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 owner_id uuid NOT NULL REFERENCES accounts,
 village_id uuid NOT NULL REFERENCES villages,
 label text NOT NULL CHECK (length(btrim(label)) BETWEEN 1 AND 50),
 street text NOT NULL CHECK (length(btrim(street)) BETWEEN 1 AND 200),
 landmark text NOT NULL CHECK (length(btrim(landmark)) BETWEEN 1 AND 100),
 notes text NOT NULL DEFAULT '' CHECK (length(notes)<=250)
);
CREATE INDEX saved_addresses_owner ON saved_addresses(owner_id,id);
