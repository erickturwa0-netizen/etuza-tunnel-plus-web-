alter table public.server_profiles
  add column if not exists slipstream_idle_timeout_seconds integer not null default 1800
  check (slipstream_idle_timeout_seconds in (0, 1800));

comment on column public.server_profiles.slipstream_idle_timeout_seconds is
  'Requested Slipstream QUIC idle timeout in seconds: 1800 for 30 minutes, 0 for no idle timeout.';
