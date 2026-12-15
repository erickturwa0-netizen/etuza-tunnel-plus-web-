alter table public.server_profiles
  add column if not exists slipstream_connection_method text not null default 'ssh'
    check (slipstream_connection_method in ('ssh', 'socks')),
  add column if not exists slipstream_socks_username text,
  add column if not exists slipstream_socks_password_enc text;
