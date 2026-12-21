create or replace function public.claim_due_ai_scheduled_tasks(p_limit integer default 10)
returns table (task_id uuid, owner_id uuid, task_title text, instruction text, scheduled_for timestamptz, action_policy text, approved_operations text[], run_id uuid)
language plpgsql security definer set search_path = public, pg_temp
as $$
declare v_now timestamptz := now();
begin
  return query
  with due as (
    select t.id from public.ai_scheduled_tasks t
    where t.status = 'active' and t.next_run_at <= v_now
      and (t.max_runs is null or t.run_count < t.max_runs)
    order by t.next_run_at asc
    limit greatest(1, least(coalesce(p_limit, 10), 25))
    for update skip locked
  ),
  claimed as (
    update public.ai_scheduled_tasks t
    set run_count = t.run_count + 1,
        last_run_at = v_now,
        next_run_at = case when t.schedule_type = 'interval' then v_now + make_interval(secs => t.interval_seconds) else t.next_run_at end,
        status = case when t.schedule_type = 'once' or (t.max_runs is not null and t.run_count + 1 >= t.max_runs) then 'completed' else 'active' end,
        updated_at = v_now
    from due where t.id = due.id returning t.*
  ),
  runs as (
    insert into public.ai_scheduled_task_runs(task_id, owner_id, status, scheduled_for, started_at)
    select c.id, c.owner_id, 'running', v_now, v_now from claimed c
    returning ai_scheduled_task_runs.id as run_id, ai_scheduled_task_runs.task_id as claimed_task_id
  )
  select c.id, c.owner_id, c.title, c.instruction, v_now, c.action_policy, c.approved_operations, r.run_id
  from claimed c join runs r on r.claimed_task_id = c.id;
end;
$$;
