-- Support an administrator-selected absolute expiry for paid access codes.
-- Existing codes keep their original duration_seconds behavior.
alter table public.vpn_access_codes
  add column if not exists access_expires_at timestamptz;

create or replace function public.redeem_vpn_access_code(p_code text,p_device_id text,p_server_profile_id uuid)
returns jsonb language plpgsql security definer set search_path=public,extensions as $$
declare
  v_code public.vpn_access_codes%rowtype;
  v_now timestamptz:=now();
  v_normalized text;
  v_hash text;
  v_attempts integer;
  v_window timestamptz;
  v_expiry timestamptz;
begin
  if p_device_id is null or length(trim(p_device_id))<8 or length(trim(p_device_id))>128 or p_server_profile_id is null then
    return jsonb_build_object('ok',false,'error','Invalid device or server identifier');
  end if;
  if not exists(
    select 1 from public.server_profiles
    where id=p_server_profile_id and enabled=true and access_code_required=true
  ) then
    return jsonb_build_object('ok',false,'error','This server does not currently require an access code');
  end if;

  v_normalized:=regexp_replace(upper(coalesce(p_code,'')),'[^A-Z0-9]','','g');
  if length(v_normalized)<10 or length(v_normalized)>40 then
    return jsonb_build_object('ok',false,'error','Code is invalid or expired');
  end if;
  v_hash:=encode(extensions.digest(v_normalized,'sha256'),'hex');

  insert into public.vpn_device_access(device_id,server_profile_id,updated_at)
  values(trim(p_device_id),p_server_profile_id,v_now)
  on conflict(device_id,server_profile_id) do nothing;

  select failed_attempts,attempts_window_started_at
    into v_attempts,v_window
  from public.vpn_device_access
  where device_id=trim(p_device_id) and server_profile_id=p_server_profile_id
  for update;

  if v_window is null or v_window<v_now-interval '15 minutes' then
    v_attempts:=0;
    v_window:=v_now;
  end if;
  if coalesce(v_attempts,0)>=8 then
    return jsonb_build_object('ok',false,'error','Too many attempts. Try again after 15 minutes.');
  end if;

  update public.vpn_device_access
  set failed_attempts=coalesce(v_attempts,0)+1,
      attempts_window_started_at=v_window,
      updated_at=v_now
  where device_id=trim(p_device_id) and server_profile_id=p_server_profile_id;

  select * into v_code
  from public.vpn_access_codes
  where code_hash=v_hash
    and server_profile_id=p_server_profile_id
    and used_at is null
    and revoked_at is null
    and redeem_by>v_now
    and (access_expires_at is null or access_expires_at>v_now)
  for update;

  if not found then
    return jsonb_build_object('ok',false,'error','Code is invalid, already used, revoked, expired, or belongs to another server');
  end if;

  v_expiry:=coalesce(v_code.access_expires_at,v_now+make_interval(secs=>v_code.duration_seconds));

  update public.vpn_access_codes
  set used_at=v_now,used_device_id=trim(p_device_id)
  where id=v_code.id and used_at is null;
  if not found then
    return jsonb_build_object('ok',false,'error','Code was already used. Request a new code.');
  end if;

  update public.vpn_device_access
  set access_expires_at=v_expiry,
      redeemed_code_id=v_code.id,
      failed_attempts=0,
      attempts_window_started_at=null,
      updated_at=v_now
  where device_id=trim(p_device_id) and server_profile_id=p_server_profile_id;

  return jsonb_build_object('ok',true,'expiresAt',v_expiry,'deviceBound',true,'serverProfileId',p_server_profile_id);
end; $$;
