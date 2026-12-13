-- Enable Supabase-managed scheduling and asynchronous HTTP requests.
-- The recurring job is intentionally created separately after explicit approval.
create extension if not exists pg_cron with schema pg_catalog;
create extension if not exists pg_net;
grant usage on schema cron to postgres;
grant all privileges on all tables in schema cron to postgres;
