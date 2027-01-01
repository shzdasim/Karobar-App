-- Day-mimic fix: a fresh/PD2010 database could have no Walk-In
-- Customer at all, so counter sales defaulted to the lowest-id named
-- customer. Walk-In is a necessary system default (not sample data):
-- ensure exactly one exists. Idempotent; a renamed COUNTER/Walk-in
-- variant already present is left as the walk-in.
INSERT INTO customers (name)
SELECT 'Walk-In Customer'
WHERE NOT EXISTS (
  SELECT 1 FROM customers WHERE LOWER(TRIM(name)) LIKE '%walk%in%'
);
