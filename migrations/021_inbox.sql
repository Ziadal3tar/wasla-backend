CREATE INDEX inbox_unread ON notifications(recipient_id) WHERE read_at IS NULL;
CREATE INDEX inbox_reminders ON notifications(recipient_id,order_id) WHERE event='reminder';
