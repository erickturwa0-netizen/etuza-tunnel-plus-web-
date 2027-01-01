alter table public.vpn_device_access
  add column if not exists access_session_id uuid;

create or replace function public.start_vpn_access_session(
  p_device_id text,
  p_server_profile_id uuid,
  p_access_session_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_enabled boolean;
  v_grace integer;
begin
  if p_device_id is null
     or length(trim(p_device_id)) < 8
     or length(trim(p_device_id)) > 128
     or p_server_profile_id is null
     or p_access_session_id is null then
    return jsonb_build_object('ok', false, 'error', 'Invalid device, server or session identifier');
  end if;

  select coalesce(sp.access_code_required, false),
         coalesce(sp.access_grace_seconds, 10)
    into v_enabled, v_grace
  from public.server_profiles as sp
  where sp.id = p_server_profile_id
    and sp.enabled = true;

  if not found then
    return jsonb_build_object('ok', false, 'error', 'Server profile is unavailable');
  end if;

  insert into public.vpn_device_access as current_access (
    device_id,
    server_profile_id,
    access_session_id,
    grace_started_at,
    access_expires_at,
    permanent_access,
    redeemed_code_id,
    updated_at
  )
  values (
    trim(p_device_id),
    p_server_profile_id,
    p_access_session_id,
    case when v_enabled then pg_catalog.now() else null end,
    null,
    false,
    null,
    pg_catalog.now()
  )
  on conflict (device_id, server_profile_id) do update
  set
    access_session_id = excluded.access_session_id,
    grace_started_at = case
      when current_access.access_session_id is distinct from excluded.access_session_id
        then case when v_enabled then pg_catalog.now() else null end
      when v_enabled
        then coalesce(current_access.grace_started_at, pg_catalog.now())
      else null
    end,
    access_expires_at = case
      when current_access.access_session_id is distinct from excluded.access_session_id
        then null
      else current_access.access_expires_at
    end,
    permanent_access = case
      when current_access.access_session_id is distinct from excluded.access_session_id
        then false
      else current_access.permanent_access
    end,
    redeemed_code_id = case
      when current_access.access_session_id is distinct from excluded.access_session_id
        then null
      else current_access.redeemed_code_id
    end,
    updated_at = pg_catalog.now();

  return jsonb_build_object(
    'ok', true,
    'sessionId', p_access_session_id,
    'enabled', v_enabled,
    'graceSeconds', v_grace
  );
end;
$function$;

create or replace function public.get_vpn_access_policy(
  p_device_id text,
  p_server_profile_id uuid,
  p_access_session_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_enabled boolean;
  v_grace integer;
  v_started timestamptz;
  v_expires timestamptz;
  v_permanent boolean;
  v_session_id uuid;
  v_remaining integer;
begin
  if p_device_id is null
     or length(trim(p_device_id)) < 8
     or length(trim(p_device_id)) > 128
     or p_server_profile_id is null
     or p_access_session_id is null then
    return jsonb_build_object(
      'enabled', true,
      'allowed', false,
      'sessionValid', false,
      'blocked', true,
      'graceSeconds', 0,
      'error', 'Invalid device, server or session identifier'
    );
  end if;

  select coalesce(sp.access_code_required, false),
         coalesce(sp.access_grace_seconds, 10)
    into v_enabled, v_grace
  from public.server_profiles as sp
  where sp.id = p_server_profile_id
    and sp.enabled = true;

  if not found then
    return jsonb_build_object(
      'enabled', true,
      'allowed', false,
      'sessionValid', false,
      'blocked', true,
      'graceSeconds', 0,
      'error', 'Server profile is unavailable'
    );
  end if;

  select da.access_session_id,
         da.grace_started_at,
         da.access_expires_at,
         da.permanent_access
    into v_session_id, v_started, v_expires, v_permanent
  from public.vpn_device_access as da
  where da.device_id = trim(p_device_id)
    and da.server_profile_id = p_server_profile_id
  for update;

  if not found or v_session_id is distinct from p_access_session_id then
    return jsonb_build_object(
      'enabled', v_enabled,
      'allowed', false,
      'sessionValid', false,
      'blocked', true,
      'graceSeconds', 0
    );
  end if;

  if not v_enabled then
    return jsonb_build_object(
      'enabled', false,
      'allowed', true,
      'sessionValid', true,
      'graceSeconds', v_grace
    );
  end if;

  if coalesce(v_permanent, false) then
    return jsonb_build_object(
      'enabled', true,
      'allowed', true,
      'sessionValid', true,
      'permanent', true,
      'expiresAt', null,
      'graceSeconds', v_grace
    );
  end if;

  if v_expires is not null and v_expires > pg_catalog.now() then
    return jsonb_build_object(
      'enabled', true,
      'allowed', true,
      'sessionValid', true,
      'expiresAt', v_expires,
      'permanent', false,
      'graceSeconds', v_grace,
      'remainingSeconds', greatest(
        0,
        ceil(extract(epoch from (v_expires - pg_catalog.now())))::integer
      )
    );
  end if;

  if v_started is null then
    update public.vpn_device_access
    set grace_started_at = pg_catalog.now(),
        updated_at = pg_catalog.now()
    where device_id = trim(p_device_id)
      and server_profile_id = p_server_profile_id
      and access_session_id = p_access_session_id;
    v_started := pg_catalog.now();
  end if;

  v_remaining := greatest(
    0,
    ceil(
      extract(epoch from (
        (v_started + make_interval(secs => v_grace)) - pg_catalog.now()
      ))
    )::integer
  );

  return jsonb_build_object(
    'enabled', true,
    'allowed', false,
    'sessionValid', true,
    'graceSeconds', v_remaining,
    'graceUntil', v_started + make_interval(secs => v_grace),
    'blocked', (v_remaining <= 0)
  );
end;
$function$;

create or replace function public.redeem_vpn_access_code(
  p_code text,
  p_device_id text,
  p_server_profile_id uuid,
  p_access_session_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_code public.vpn_access_codes%rowtype;
  v_now timestamptz := pg_catalog.now();
  v_normalized text;
  v_hash text;
  v_attempts integer;
  v_window timestamptz;
  v_expiry timestamptz;
  v_is_permanent boolean;
  v_is_shared boolean;
  v_session_id uuid;
begin
  if p_device_id is null
     or length(trim(p_device_id)) < 8
     or length(trim(p_device_id)) > 128
     or p_server_profile_id is null
     or p_access_session_id is null then
    return jsonb_build_object('ok', false, 'error', 'Invalid device, server or session identifier');
  end if;

  if not exists (
    select 1
    from public.server_profiles as sp
    where sp.id = p_server_profile_id
      and sp.enabled = true
      and sp.access_code_required = true
  ) then
    return jsonb_build_object('ok', false, 'error', 'This server does not currently require an access code');
  end if;

  select da.access_session_id, da.failed_attempts, da.attempts_window_started_at
    into v_session_id, v_attempts, v_window
  from public.vpn_device_access as da
  where da.device_id = trim(p_device_id)
    and da.server_profile_id = p_server_profile_id
  for update;

  if not found or v_session_id is distinct from p_access_session_id then
    return jsonb_build_object(
      'ok', false,
      'error', 'This VPN connection has expired. Reconnect and request a new access code.'
    );
  end if;

  v_normalized := regexp_replace(upper(coalesce(p_code, '')), '[^A-Z0-9]', '', 'g');
  if length(v_normalized) < 10 or length(v_normalized) > 40 then
    return jsonb_build_object('ok', false, 'error', 'Code is invalid or expired');
  end if;

  v_hash := encode(extensions.digest(v_normalized, 'sha256'), 'hex');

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
  where device_id = trim(p_device_id)
    and server_profile_id = p_server_profile_id
    and access_session_id = p_access_session_id;

  select *
    into v_code
  from public.vpn_access_codes
  where code_hash = v_hash
    and server_profile_id = p_server_profile_id
    and revoked_at is null
    and (redeem_by is null or redeem_by > v_now)
    and (usage_mode = 'any_device' or used_at is null)
  for update;

  if not found then
    return jsonb_build_object(
      'ok', false,
      'error', 'Code is invalid, already used, revoked, expired, or belongs to another server'
    );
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
  where device_id = trim(p_device_id)
    and server_profile_id = p_server_profile_id
    and access_session_id = p_access_session_id;

  if not found then
    return jsonb_build_object('ok', false, 'error', 'This VPN connection is no longer active. Request a new code.');
  end if;

  if not v_is_shared then
    delete from public.vpn_access_codes where id = v_code.id;
  end if;

  return jsonb_build_object(
    'ok', true,
    'expiresAt', v_expiry,
    'permanent', v_is_permanent,
    'shared', v_is_shared,
    'deviceBound', not v_is_shared,
    'serverProfileId', p_server_profile_id,
    'sessionBound', true,
    'sessionId', p_access_session_id
  );
end;
$function$;

revoke all on function public.start_vpn_access_session(text, uuid, uuid) from public, anon, authenticated;
revoke all on function public.get_vpn_access_policy(text, uuid, uuid) from public, anon, authenticated;
revoke all on function public.redeem_vpn_access_code(text, text, uuid, uuid) from public, anon, authenticated;

grant execute on function public.start_vpn_access_session(text, uuid, uuid) to anon, authenticated;
grant execute on function public.get_vpn_access_policy(text, uuid, uuid) to anon, authenticated;
grant execute on function public.redeem_vpn_access_code(text, text, uuid, uuid) to anon, authenticated;
