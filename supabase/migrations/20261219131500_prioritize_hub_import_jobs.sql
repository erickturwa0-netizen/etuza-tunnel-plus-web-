create or replace function public.claim_hub_import_job()
returns setof public.hub_import_jobs
language plpgsql
security definer
set search_path = public
as $$
begin
  return query
  with candidate as (
    select id
    from public.hub_import_jobs
    where status in ('queued','running')
      and (retry_after is null or retry_after <= now())
      and (lease_expires_at is null or lease_expires_at < now())
    order by
      case when completed_at is null then 0 else 1 end,
      updated_at asc,
      created_at asc
    for update skip locked
    limit 1
  )
  update public.hub_import_jobs j
  set status='running',
      lease_expires_at=now()+interval '90 seconds',
      heartbeat_at=now(),
      started_at=coalesce(started_at,now()),
      updated_at=now()
  from candidate
  where j.id=candidate.id
  returning j.*;
end;
$$;

revoke all on function public.claim_hub_import_job() from public, anon, authenticated;
grant execute on function public.claim_hub_import_job() to service_role;
