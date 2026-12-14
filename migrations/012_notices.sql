ALTER TABLE notifications DROP CONSTRAINT notifications_event_check,
 ADD CHECK(event IN ('assigned','message','arrive','propose','withdraw','approve','reject','complete','caseQuestion','caseDecision','caseFinal','violation','violationReview',
 'offer','offerChanged','invitation','declined','replyExpired','offerExpired','notChosen','cancelled','reminder'));
-- Only one deadline can apply: exclusive reply, exclusive quote, or confirmed booking.
ALTER TABLE orders ADD COLUMN notice_due_at timestamptz;
UPDATE orders o SET notice_due_at=CASE
 WHEN status='assigned' THEN scheduled_at - current_setting('wasla.reminder_seconds')::int * interval '1 second'
 WHEN direct_state='waiting' THEN reply_until
 WHEN direct_state='offered' THEN (SELECT expires_at FROM offers WHERE order_id=o.id AND status='active' AND driver_id=o.direct_driver_id)
 END
 WHERE (status='assigned' AND scheduled_at>clock_timestamp()) OR
 (status='awaiting_offers' AND direct_state IN ('waiting','offered'));
CREATE INDEX due_notifications ON orders(notice_due_at,id) WHERE notice_due_at IS NOT NULL;
ALTER TABLE offers ADD COLUMN notice_source integer GENERATED ALWAYS AS IDENTITY;
