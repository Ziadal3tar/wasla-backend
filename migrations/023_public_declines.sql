-- A public refusal belongs to one driver. It never closes the order for other drivers.
CREATE TABLE public_declines (
  driver_id uuid NOT NULL REFERENCES accounts,
  order_id integer NOT NULL REFERENCES orders,
  declined_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(driver_id,order_id)
);
