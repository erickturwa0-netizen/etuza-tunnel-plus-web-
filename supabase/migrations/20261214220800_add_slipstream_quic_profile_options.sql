alter table public.server_profiles
  add column if not exists slipstream_keep_alive_interval integer not null default 5000
    check (slipstream_keep_alive_interval between 1 and 65535),
  add column if not exists slipstream_congestion_control text not null default 'bbr'
    check (slipstream_congestion_control in ('bbr', 'dcubic')),
  add column if not exists slipstream_gso boolean not null default false;
