-- ETUZA Tunnel: configurable access-code expiry and redemption scope.
-- Legacy codes keep duration-based access and their existing 24-hour redeem deadline.
alter table public.vpn_access_codes
  add column if not exists usage_mode text not null default 'single_device',
  add column if not exists validity_mode text not null default 'duration';

alter table public.vpn_access_codes
  alter column redeem_by drop not null;

alter table public.vpn_device_access
  add column if not exists permanent_access boolean not null default false;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'vpn_access_codes_usage_mode_check'
      and conrelid = 'public.vpn_access_codes'::regclass
  ) then
    alter table public.vpn_access_codes
      add constraint vpn_access_codes_usage_mode_check
      check (usage_mode in ('single_device', 'any_device'));
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'vpn_access_codes_validity_mode_check'
      and conrelid = 'public.vpn_access_codes'::regclass
  ) then
    alter table public.vpn_access_codes
      add constraint vpn_access_codes_validity_mode_check
      check (validity_mode in ('duration', 'custom', 'permanent'));
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'vpn_access_codes_validity_deadline_check'
      and conrelid = 'public.vpn_access_codes'::regclass
  ) then
    alter table public.vpn_access_codes
      add constraint vpn_access_codes_validity_deadline_check
      check (
        (validity_mode = 'permanent' and redeem_by is null)
        or
        (validity_mode in ('duration', 'custom') and redeem_by is not null)
      );
  end if;
end;
$$;

create or replace function public.get_vpn_access_policy(
  p_device_id text,
  p_server_profile_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, extensions
as $$
declare
  v_enabled boolean;
  v_grace integer;
  v_started timestamptz;
  v_expires timestamptz;
  v_permanent boolean;
  v_remaining integer;
begin
  if p_device_id is null or length(trim(p_device_id)) < 8
     or length(trim(p_device_id)) > 128 or p_server_profile_id is null then
    return jsonb_build_object('enabled', true, 'allowed', false, 'blocked', true,
      'graceSeconds', 0, 'error', 'Invalid device or server identifier');
  end if;

  select access_code_required, access_grace_seconds
    into v_enabled, v_grace
  from public.server_profiles
  where id = p_server_profile_id and enabled = true;

  if not found then
    return jsonb_build_object('enabled', true, 'allowed', false, 'blocked', true,
      'graceSeconds', 0, 'error', 'Server profile is unavailable');
  end if;

  v_enabled := coalesce(v_enabled, false);
  v_grace := coalesce(v_grace, 25);
  if not v_enabled then
    return jsonb_build_object('enabled', false, 'allowed', true, 'graceSeconds', v_grace);
  end if;

  insert into public.vpn_device_access(device_id, server_profile_id, grace_started_at, updated_at)
  values (trim(p_device_id), p_server_profile_id, now(), now())
  on conflict (device_id, server_profile_id) do nothing;

  select grace_started_at, access_expires_at, permanent_access
    into v_started, v_expires, v_permanent
  from public.vpn_device_access
  where device_id = trim(p_device_id) and server_profile_id = p_server_profile_id
  for update;

  if coalesce(v_permanent, false) then
    return jsonb_build_object('enabled', true, 'allowed', true, 'permanent', true,
      'expiresAt', null, 'graceSeconds', v_grace);
  end if;

  if v_expires is not null and v_expires > now() then
    return jsonb_build_object('enabled', true, 'allowed', true, 'expiresAt', v_expires,
      'permanent', false, 'graceSeconds', v_grace,
      'remainingSeconds', greatest(0, ceil(extract(epoch from (v_expires - now())))::integer));
  end if;

  if v_started is null then
    update public.vpn_device_access
      set grace_started_at = now(), updated_at = now()
    where device_id = trim(p_device_id) and server_profile_id = p_server_profile_id;
    v_started := now();
  end if;

  v_remaining := greatest(0, ceil(extract(epoch from
    ((v_started + make_interval(secs => v_grace)) - now())))::integer);

  return jsonb_build_object('enabled', true, 'allowed', false, 'graceSeconds', v_remaining,
    'graceUntil', v_started + make_interval(secs => v_grace), 'blocked', (v_remaining <= 0));
end;
$$;

create or replace function public.redeem_vpn_access_code(
  p_code text,
  p_device_id text,
  p_server_profile_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, extensions
as $$
declare
  v_code public.vpn_access_codes%rowtype;
  v_now timestamptz := now();
  v_normalized text;
  v_hash text;
  v_attempts integer;
  v_window timestamptz;
  v_expiry timestamptz;
  v_is_permanent boolean;
  v_is_shared boolean;
begin
  if p_device_id is null or length(trim(p_device_id)) < 8
     or length(trim(p_device_id)) > 128 or p_server_profile_id is null then
    return jsonb_build_object('ok', false, 'error', 'Invalid device or server identifier');
  end if;

  if not exists (
    select 1 from public.server_profiles
    where id = p_server_profile_id and enabled = true and access_code_required = true
  ) then
    return jsonb_build_object('ok', false, 'error', 'This server does not currently require an access code');
  end if;

  v_normalized := regexp_replace(upper(coalesce(p_code, '')), '[^A-Z0-9]', '', 'g');
  if length(v_normalized) < 10 or length(v_normalized) > 40 then
    return jsonb_build_object('ok', false, 'error', 'Code is invalid or expired');
  end if;
  v_hash := encode(extensions.digest(v_normalized, 'sha256'), 'hex');

  insert into public.vpn_device_access(device_id, server_profile_id, updated_at)
  values (trim(p_device_id), p_server_profile_id, v_now)
  on conflict (device_id, server_profile_id) do nothing;

  select failed_attempts, attempts_window_started_at
    into v_attempts, v_window
  from public.vpn_device_access
  where device_id = trim(p_device_id) and server_profile_id = p_server_profile_id
  for update;

  if v_window is null or v_window < v_now - interval '15 minutes' then
    v_attempts := 0;
    v_window := v_now;
  end if;
  if coalesce(v_attempts, 0) >= 8 then
    return jsonb_build_object('ok', false, 'error', 'Too many attempts. Try again after 15 minutes.');
  end if;

  update public.vpn_device_access
    set failed_attempts = coalesce(v_attempts, 0) + 1,
        attempts_window_started_at = v_window,
        updated_at = v_now
  where device_id = trim(p_device_id) and server_profile_id = p_server_profile_id;

  select * into v_code
  from public.vpn_access_codes
  where code_hash = v_hash
    and server_profile_id = p_server_profile_id
    and revoked_at is null
    and (redeem_by is null or redeem_by > v_now)
    and (usage_mode = 'any_device' or used_at is null)
  for update;

  if not found then
    return jsonb_build_object('ok', false,
      'error', 'Code is invalid, already used, revoked, expired, or belongs to another server');
  end if;

  v_is_permanent := v_code.validity_mode = 'permanent';
  v_is_shared := v_code.usage_mode = 'any_device';

  if v_code.validity_mode = 'custom' then
    if v_code.redeem_by is null or v_code.redeem_by <= v_now then
      return jsonb_build_object('ok', false, 'error', 'Code is expired');
    end if;
    v_expiry := v_code.redeem_by;
  elsif v_is_permanent then
    v_expiry := null;
  else
    v_expiry := v_now + make_interval(secs => v_code.duration_seconds);
  end if;

  update public.vpn_access_codes
    set used_at = coalesce(used_at, v_now),
        used_device_id = coalesce(used_device_id, trim(p_device_id))
  where id = v_code.id;

  update public.vpn_device_access
    set access_expires_at = v_expiry,
        permanent_access = v_is_permanent,
        redeemed_code_id = v_code.id,
        failed_attempts = 0,
        attempts_window_started_at = null,
        updated_at = v_now
  where device_id = trim(p_device_id) and server_profile_id = p_server_profile_id;

  -- A single-device code is consumed and removed after the first successful redeem.
  -- ON DELETE SET NULL preserves the device's expiry/permanent grant.
  if not v_is_shared then
    delete from public.vpn_access_codes where id = v_code.id;
  end if;

  return jsonb_build_object(
    'ok', true,
    'expiresAt', v_expiry,
    'permanent', v_is_permanent,
    'shared', v_is_shared,
    'deviceBound', not v_is_shared,
    'serverProfileId', p_server_profile_id
  );
end;
$$;

revoke all on function public.get_vpn_access_policy(text, uuid) from public;
revoke all on function public.redeem_vpn_access_code(text, text, uuid) from public;
grant execute on function public.get_vpn_access_policy(text, uuid) to anon, authenticated;
grant execute on function public.redeem_vpn_access_code(text, text, uuid) to anon, authenticated;
