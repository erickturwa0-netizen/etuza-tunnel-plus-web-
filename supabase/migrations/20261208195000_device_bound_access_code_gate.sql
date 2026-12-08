-- Device-bound, one-use Access Code Gate for ETUZA TUNNEL PLUS.
create table public.vpn_access_settings (
  id smallint primary key default 1 check (id = 1),
  enabled boolean not null default false,
  grace_seconds integer not null default 60 check (grace_seconds between 15 and 300),
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users(id)
);
insert into public.vpn_access_settings (id, enabled, grace_seconds)
values (1, false, 60) on conflict (id) do nothing;

create table public.vpn_access_codes (
  id uuid primary key default gen_random_uuid(),
  code_hash text not null unique,
  duration_seconds integer not null check (duration_seconds between 60 and 2592000),
  redeem_by timestamptz not null,
  used_at timestamptz,
  used_device_id text,
  revoked_at timestamptz,
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  constraint vpn_access_code_use_pair check (
    (used_at is null and used_device_id is null) or
    (used_at is not null and used_device_id is not null)
  )
);
create table public.vpn_device_access (
  device_id text primary key,
  grace_started_at timestamptz,
  access_expires_at timestamptz,
  redeemed_code_id uuid references public.vpn_access_codes(id),
  failed_attempts integer not null default 0,
  attempts_window_started_at timestamptz,
  updated_at timestamptz not null default now()
);
alter table public.vpn_access_settings enable row level security;
alter table public.vpn_access_codes enable row level security;
alter table public.vpn_device_access enable row level security;
create policy "Admins manage VPN access settings" on public.vpn_access_settings for all to authenticated
using ((select auth.jwt() -> 'app_metadata' ->> 'role') = 'admin')
with check ((select auth.jwt() -> 'app_metadata' ->> 'role') = 'admin');
create policy "Admins manage VPN access codes" on public.vpn_access_codes for all to authenticated
using ((select auth.jwt() -> 'app_metadata' ->> 'role') = 'admin')
with check ((select auth.jwt() -> 'app_metadata' ->> 'role') = 'admin');
create policy "Admins manage VPN device access" on public.vpn_device_access for all to authenticated
using ((select auth.jwt() -> 'app_metadata' ->> 'role') = 'admin')
with check ((select auth.jwt() -> 'app_metadata' ->> 'role') = 'admin');
grant select, update on public.vpn_access_settings to authenticated;
grant select, insert, update on public.vpn_access_codes to authenticated;
grant select, update on public.vpn_device_access to authenticated;

create or replace function public.get_vpn_access_policy(p_device_id text)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare v_enabled boolean; v_grace integer; v_started timestamptz; v_expires timestamptz; v_remaining integer;
begin
  if p_device_id is null or length(trim(p_device_id)) < 8 or length(trim(p_device_id)) > 128 then
    return jsonb_build_object('enabled', true, 'allowed', false, 'graceSeconds', 0, 'error', 'Invalid device identifier');
  end if;
  select enabled, grace_seconds into v_enabled, v_grace from public.vpn_access_settings where id = 1;
  v_enabled := coalesce(v_enabled, false); v_grace := coalesce(v_grace, 60);
  if not v_enabled then return jsonb_build_object('enabled', false, 'allowed', true, 'graceSeconds', v_grace); end if;
  insert into public.vpn_device_access(device_id, grace_started_at, updated_at)
  values(trim(p_device_id), now(), now()) on conflict(device_id) do nothing;
  select grace_started_at, access_expires_at into v_started, v_expires
  from public.vpn_device_access where device_id = trim(p_device_id) for update;
  if v_expires is not null and v_expires > now() then
    return jsonb_build_object('enabled', true, 'allowed', true, 'expiresAt', v_expires,
      'graceSeconds', v_grace, 'remainingSeconds', greatest(0, ceil(extract(epoch from (v_expires-now())))::integer));
  end if;
  if v_started is null then
    update public.vpn_device_access set grace_started_at=now(), updated_at=now() where device_id=trim(p_device_id);
    v_started := now();
  end if;
  v_remaining := greatest(0, ceil(extract(epoch from ((v_started+make_interval(secs=>v_grace))-now())))::integer);
  return jsonb_build_object('enabled', true, 'allowed', false, 'graceSeconds', v_remaining,
    'graceUntil', v_started+make_interval(secs=>v_grace), 'blocked', (v_remaining<=0));
end; $$;

create or replace function public.redeem_vpn_access_code(p_code text, p_device_id text)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare v_code public.vpn_access_codes%rowtype; v_now timestamptz:=now(); v_normalized text; v_hash text;
  v_attempts integer; v_window timestamptz; v_expiry timestamptz;
begin
  if p_device_id is null or length(trim(p_device_id))<8 or length(trim(p_device_id))>128 then
    return jsonb_build_object('ok',false,'error','Invalid device identifier');
  end if;
  v_normalized:=regexp_replace(upper(coalesce(p_code,'')),'[^A-Z0-9]','','g');
  if length(v_normalized)<10 or length(v_normalized)>40 then return jsonb_build_object('ok',false,'error','Code is invalid or expired'); end if;
  v_hash:=encode(extensions.digest(v_normalized,'sha256'),'hex');
  insert into public.vpn_device_access(device_id,updated_at) values(trim(p_device_id),v_now) on conflict(device_id) do nothing;
  select failed_attempts,attempts_window_started_at into v_attempts,v_window
  from public.vpn_device_access where device_id=trim(p_device_id) for update;
  if v_window is null or v_window<v_now-interval '15 minutes' then v_attempts:=0; v_window:=v_now; end if;
  if coalesce(v_attempts,0)>=8 then return jsonb_build_object('ok',false,'error','Too many attempts. Try again after 15 minutes.'); end if;
  update public.vpn_device_access set failed_attempts=coalesce(v_attempts,0)+1,attempts_window_started_at=v_window,updated_at=v_now
  where device_id=trim(p_device_id);
  select * into v_code from public.vpn_access_codes
  where code_hash=v_hash and used_at is null and revoked_at is null and redeem_by>v_now for update;
  if not found then return jsonb_build_object('ok',false,'error','Code is invalid, already used, revoked or expired.'); end if;
  v_expiry:=v_now+make_interval(secs=>v_code.duration_seconds);
  update public.vpn_access_codes set used_at=v_now,used_device_id=trim(p_device_id) where id=v_code.id and used_at is null;
  if not found then return jsonb_build_object('ok',false,'error','Code was already used. Request a new code.'); end if;
  update public.vpn_device_access set access_expires_at=v_expiry,redeemed_code_id=v_code.id,
    failed_attempts=0,attempts_window_started_at=null,updated_at=v_now where device_id=trim(p_device_id);
  return jsonb_build_object('ok',true,'expiresAt',v_expiry,'deviceBound',true);
end; $$;
revoke all on function public.get_vpn_access_policy(text) from public;
revoke all on function public.redeem_vpn_access_code(text,text) from public;
grant execute on function public.get_vpn_access_policy(text) to anon,authenticated;
grant execute on function public.redeem_vpn_access_code(text,text) to anon,authenticated;
