-- Preserve the delivery identity only across uninterrupted, identical renewals.
-- Existing offers keep their own source. No old push job is re-enqueued.
ALTER TABLE offers ADD COLUMN continued_notice integer;
