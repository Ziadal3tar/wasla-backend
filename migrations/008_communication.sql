CREATE TABLE order_messages (
 id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 order_id integer NOT NULL REFERENCES orders(id),
 sender_id uuid NOT NULL REFERENCES accounts(id),
 attempt uuid NOT NULL,
 fingerprint text NOT NULL,
 body text NOT NULL CHECK (char_length(body)<=1000),
 attachment text CHECK (attachment IN ('product','invoice')),
 jpeg bytea,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(order_id,sender_id,attempt),
 CHECK ((attachment IS NULL)=(jpeg IS NULL)),
 CHECK (body<>'' OR jpeg IS NOT NULL),
 CHECK (octet_length(jpeg) BETWEEN 1 AND 4194304)
);
CREATE INDEX chat_history ON order_messages(order_id,id);
CREATE TABLE notifications (
 id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 recipient_id uuid NOT NULL REFERENCES accounts(id),
 order_id integer NOT NULL REFERENCES orders(id),
 audience text NOT NULL CHECK(audience IN ('customer','driver')),
 event text NOT NULL CHECK(event IN ('assigned','message','arrive','propose','withdraw','approve','reject','complete')),
 source_id integer NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 read_at timestamptz,
 UNIQUE (recipient_id,order_id,event,source_id)
);
CREATE INDEX inbox_history ON notifications(recipient_id,id);
