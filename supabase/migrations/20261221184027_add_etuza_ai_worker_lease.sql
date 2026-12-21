create table if not exists public.ai_agent_worker_lease (
  id boolean primary key default true check (id = true),
  lease_until timestamptz not null default '-infinity'::timestamptz,
  updated_at timestamptz not null default now()
);
alter table public.ai_agent_worker_lease enable row level security;
grant select, insert, update, delete on public.ai_agent_worker_lease to service_role;

create or replace function public.acquire_ai_agent_worker_lease(p_lease_seconds integer default 270)
returns boolean
language plpgsql security definer set search_path = public, pg_temp
as $$
declare v_acquired boolean := false;
begin
  insert into public.ai_agent_worker_lease(id, lease_until, updated_at)
  values (true, now() + make_interval(secs => greatest(30, least(coalesce(p_lease_seconds, 270), 290))), now())
  on conflict (id) do update
    set lease_until = excluded.lease_until,
        updated_at = now()
    where public.ai_agent_worker_lease.lease_until < now()
  returning true into v_acquired;
  return coalesce(v_acquired, false);
end;
$$;

create or replace function public.release_ai_agent_worker_lease()
returns void
language sql security definer set search_path = public, pg_temp
as $$
  update public.ai_agent_worker_lease
  set lease_until = now(), updated_at = now()
  where id = true;
$$;

revoke all on function public.acquire_ai_agent_worker_lease(integer) from public, anon, authenticated;
revoke all on function public.release_ai_agent_worker_lease() from public, anon, authenticated;
grant execute on function public.acquire_ai_agent_worker_lease(integer) to service_role;
grant execute on function public.release_ai_agent_worker_lease() to service_role;
