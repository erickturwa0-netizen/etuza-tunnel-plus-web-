-- Persistent device telemetry from ETUZA VPN clients.
create table if not exists public.vpn_device_sessions (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null unique,
  device_id text not null,
  device_label text,
  server_profile_id uuid references public.server_profiles(id) on delete set null,
  connected_at timestamptz not null default now(),
  disconnected_at timestamptz,
  last_seen_at timestamptz not null default now(),
  bytes_up bigint not null default 0 check (bytes_up >= 0),
  bytes_down bigint not null default 0 check (bytes_down >= 0),
  status text not null default 'connected'
    check (status in ('connected', 'disconnected', 'failed')),
  app_version text
);
create index if not exists vpn_device_sessions_device_id_idx on public.vpn_device_sessions(device_id);
create index if not exists vpn_device_sessions_last_seen_idx on public.vpn_device_sessions(last_seen_at desc);
create index if not exists vpn_device_sessions_server_profile_idx on public.vpn_device_sessions(server_profile_id);

create table if not exists public.vpn_device_usage_daily (
  device_id text not null,
  usage_day date not null default ((now() at time zone 'utc')::date),
  bytes_up bigint not null default 0 check (bytes_up >= 0),
  bytes_down bigint not null default 0 check (bytes_down >= 0),
  updated_at timestamptz not null default now(),
  primary key (device_id, usage_day)
);

alter table public.vpn_device_sessions enable row level security;
alter table public.vpn_device_usage_daily enable row level security;
revoke all on public.vpn_device_sessions from anon;
revoke all on public.vpn_device_usage_daily from anon;
grant select on public.vpn_device_sessions to authenticated;
grant select on public.vpn_device_usage_daily to authenticated;
grant all on public.vpn_device_sessions to service_role;
grant all on public.vpn_device_usage_daily to service_role;

drop policy if exists "Admins read device VPN sessions" on public.vpn_device_sessions;
create policy "Admins read device VPN sessions" on public.vpn_device_sessions
for select to authenticated
using ((select (auth.jwt() -> 'app_metadata' ->> 'role')) = 'admin');

drop policy if exists "Admins read device daily usage" on public.vpn_device_usage_daily;
create policy "Admins read device daily usage" on public.vpn_device_usage_daily
for select to authenticated
using ((select (auth.jwt() -> 'app_metadata' ->> 'role')) = 'admin');

create or replace function public.record_vpn_device_usage(
  p_session_id uuid, p_device_id text, p_device_label text, p_server_profile_id uuid,
  p_app_version text, p_event text, p_bytes_up bigint, p_bytes_down bigint
)
returns jsonb language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v_session_id uuid;
  v_status text;
  v_disconnected_at timestamptz;
begin
  if p_session_id is null or p_device_id is null
     or length(trim(p_device_id)) < 8 or length(trim(p_device_id)) > 128
     or p_event is null or p_event not in ('connected', 'heartbeat', 'disconnected')
     or p_bytes_up is null or p_bytes_up < 0 or p_bytes_up > 1073741824
     or p_bytes_down is null or p_bytes_down < 0 or p_bytes_down > 1073741824 then
    return jsonb_build_object('ok', false, 'error', 'Invalid usage event');
  end if;
  v_status := case when p_event = 'disconnected' then 'disconnected' else 'connected' end;
  v_disconnected_at := case when p_event = 'disconnected' then now() else null end;

  insert into public.vpn_device_sessions (
    session_id, device_id, device_label, server_profile_id,
    connected_at, disconnected_at, last_seen_at, bytes_up, bytes_down, status, app_version
  ) values (
    p_session_id, trim(p_device_id), nullif(left(trim(coalesce(p_device_label, '')), 160), ''),
    p_server_profile_id, now(), v_disconnected_at, now(), p_bytes_up, p_bytes_down,
    v_status, nullif(left(trim(coalesce(p_app_version, '')), 60), '')
  )
  on conflict (session_id) do update set
    device_label = coalesce(excluded.device_label, public.vpn_device_sessions.device_label),
    server_profile_id = coalesce(excluded.server_profile_id, public.vpn_device_sessions.server_profile_id),
    last_seen_at = now(),
    bytes_up = public.vpn_device_sessions.bytes_up + excluded.bytes_up,
    bytes_down = public.vpn_device_sessions.bytes_down + excluded.bytes_down,
    status = v_status,
    disconnected_at = v_disconnected_at,
    app_version = coalesce(excluded.app_version, public.vpn_device_sessions.app_version)
  where public.vpn_device_sessions.device_id = excluded.device_id
  returning session_id into v_session_id;

  if v_session_id is null then
    return jsonb_build_object('ok', false, 'error', 'Session not found or device mismatch');
  end if;

  if p_bytes_up > 0 or p_bytes_down > 0 then
    insert into public.vpn_device_usage_daily(device_id, usage_day, bytes_up, bytes_down, updated_at)
    values (trim(p_device_id), (now() at time zone 'utc')::date, p_bytes_up, p_bytes_down, now())
    on conflict (device_id, usage_day) do update set
      bytes_up = public.vpn_device_usage_daily.bytes_up + excluded.bytes_up,
      bytes_down = public.vpn_device_usage_daily.bytes_down + excluded.bytes_down,
      updated_at = now();
  end if;
  return jsonb_build_object('ok', true, 'sessionId', v_session_id);
end;
$$;
revoke all on function public.record_vpn_device_usage(uuid, text, text, uuid, text, text, bigint, bigint) from public, anon, authenticated;
grant execute on function public.record_vpn_device_usage(uuid, text, text, uuid, text, text, bigint, bigint) to service_role;
