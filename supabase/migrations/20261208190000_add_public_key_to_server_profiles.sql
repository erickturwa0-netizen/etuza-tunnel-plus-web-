-- DNSTT clients require the server public key to establish the DNS tunnel.
alter table public.server_profiles
  add column if not exists public_key text;
