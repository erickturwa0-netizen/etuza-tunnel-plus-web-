alter table public.server_profiles
  drop constraint if exists server_profiles_tunnel_type_check;

alter table public.server_profiles
  add constraint server_profiles_tunnel_type_check
  check (tunnel_type = any (array['dnstt_ssh'::text, 'slipstream_ssh'::text, 'slowdns_vless'::text]));

alter table public.server_profiles
  add column if not exists vless_server_port integer not null default 10086
    check (vless_server_port between 1024 and 65535),
  add column if not exists vless_ws_path text not null default '/vless'
    check (char_length(vless_ws_path) between 1 and 1024 and left(vless_ws_path, 1) = '/'),
  add column if not exists vless_tls boolean not null default false,
  add column if not exists vless_sni text null
    check (vless_sni is null or char_length(vless_sni) <= 253),
  add column if not exists vless_uuid_enc text null;

comment on column public.server_profiles.vless_uuid_enc is
  'AES-256-GCM encrypted VLESS UUID. Plain UUIDs are only returned by the authenticated server-profiles API to enabled VPN clients.';
comment on column public.server_profiles.vless_server_port is
  'Local DNSTT TCP listener port for the remote VLESS WebSocket service; defaults to 10086.';
comment on column public.server_profiles.vless_ws_path is
  'VLESS WebSocket path routed through the DNSTT local TCP listener.';
