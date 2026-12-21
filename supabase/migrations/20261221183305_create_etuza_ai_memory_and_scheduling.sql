create table if not exists public.ai_memories (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  category text not null default 'general' check (category in ('preference','decision','project_state','instruction','general')),
  title text not null check (char_length(title) between 1 and 240),
  content text not null check (char_length(content) between 1 and 20000),
  tags text[] not null default '{}',
  source text not null default 'chat' check (source in ('chat','user','project','import')),
  importance smallint not null default 3 check (importance between 1 and 5),
  pinned boolean not null default false,
  archived_at timestamptz,
  search_document tsvector generated always as (to_tsvector('simple'::regconfig, coalesce(title, '') || ' ' || coalesce(content, ''))) stored,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists ai_memories_owner_updated_idx on public.ai_memories(owner_id, updated_at desc) where archived_at is null;
create index if not exists ai_memories_search_idx on public.ai_memories using gin(search_document);
create index if not exists ai_memories_tags_idx on public.ai_memories using gin(tags);

create table if not exists public.ai_scheduled_tasks (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  title text not null check (char_length(title) between 1 and 240),
  instruction text not null check (char_length(instruction) between 1 and 12000),
  schedule_type text not null default 'once' check (schedule_type in ('once','interval')),
  timezone text not null default 'UTC' check (char_length(timezone) between 1 and 80),
  next_run_at timestamptz not null,
  interval_seconds integer check (interval_seconds is null or interval_seconds between 60 and 31536000),
  status text not null default 'active' check (status in ('active','paused','completed','cancelled')),
  action_policy text not null default 'read_only' check (action_policy in ('read_only','confirm_each_run','approved_scope')),
  approved_operations text[] not null default '{}',
  approval_confirmed_at timestamptz,
  max_runs integer check (max_runs is null or max_runs between 1 and 10000),
  run_count integer not null default 0 check (run_count >= 0),
  last_run_at timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((schedule_type = 'once' and interval_seconds is null) or (schedule_type = 'interval' and interval_seconds is not null)),
  check (action_policy <> 'approved_scope' or (approval_confirmed_at is not null and cardinality(approved_operations) > 0))
);
create index if not exists ai_scheduled_tasks_due_idx on public.ai_scheduled_tasks(next_run_at) where status = 'active';
create index if not exists ai_scheduled_tasks_owner_idx on public.ai_scheduled_tasks(owner_id, status, next_run_at);

create table if not exists public.ai_scheduled_task_runs (
  id uuid primary key default gen_random_uuid(),
  task_id uuid not null references public.ai_scheduled_tasks(id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  status text not null default 'queued' check (status in ('queued','running','succeeded','failed','awaiting_confirmation','skipped')),
  scheduled_for timestamptz not null,
  started_at timestamptz,
  completed_at timestamptz,
  result jsonb not null default '{}'::jsonb check (jsonb_typeof(result) = 'object'),
  action_plan jsonb not null default '[]'::jsonb check (jsonb_typeof(action_plan) = 'array'),
  error text,
  attempt integer not null default 1 check (attempt between 1 and 10),
  created_at timestamptz not null default now()
);
create index if not exists ai_scheduled_task_runs_owner_idx on public.ai_scheduled_task_runs(owner_id, created_at desc);
create index if not exists ai_scheduled_task_runs_task_idx on public.ai_scheduled_task_runs(task_id, created_at desc);

alter table public.ai_memories enable row level security;
alter table public.ai_scheduled_tasks enable row level security;
alter table public.ai_scheduled_task_runs enable row level security;

grant select, insert, update, delete on public.ai_memories to authenticated;
grant select, insert, update, delete on public.ai_scheduled_tasks to authenticated;
grant select on public.ai_scheduled_task_runs to authenticated;
grant select, insert, update, delete on public.ai_memories to service_role;
grant select, insert, update, delete on public.ai_scheduled_tasks to service_role;
grant select, insert, update, delete on public.ai_scheduled_task_runs to service_role;

drop policy if exists "ETUZA AI admin owns memories" on public.ai_memories;
create policy "ETUZA AI admin owns memories" on public.ai_memories
for all to authenticated
using (owner_id = (select auth.uid()) and (select auth.jwt() -> 'app_metadata' ->> 'role') = 'admin')
with check (owner_id = (select auth.uid()) and (select auth.jwt() -> 'app_metadata' ->> 'role') = 'admin');

drop policy if exists "ETUZA AI admin owns schedules" on public.ai_scheduled_tasks;
create policy "ETUZA AI admin owns schedules" on public.ai_scheduled_tasks
for all to authenticated
using (owner_id = (select auth.uid()) and (select auth.jwt() -> 'app_metadata' ->> 'role') = 'admin')
with check (owner_id = (select auth.uid()) and (select auth.jwt() -> 'app_metadata' ->> 'role') = 'admin');

drop policy if exists "ETUZA AI admin reads own task runs" on public.ai_scheduled_task_runs;
create policy "ETUZA AI admin reads own task runs" on public.ai_scheduled_task_runs
for select to authenticated
using (owner_id = (select auth.uid()) and (select auth.jwt() -> 'app_metadata' ->> 'role') = 'admin');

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
        next_run_at = case when t.schedule_type = 'interval' then v_now + make_interval(secs => t.interval_seconds) else null end,
        status = case when t.schedule_type = 'once' or (t.max_runs is not null and t.run_count + 1 >= t.max_runs) then 'completed' else 'active' end,
        updated_at = v_now
    from due where t.id = due.id returning t.*
  ),
  runs as (
    insert into public.ai_scheduled_task_runs(task_id, owner_id, status, scheduled_for, started_at)
    select c.id, c.owner_id, 'running', v_now, v_now from claimed c returning id, task_id
  )
  select c.id, c.owner_id, c.title, c.instruction, v_now, c.action_policy, c.approved_operations, r.id
  from claimed c join runs r on r.task_id = c.id;
end;
$$;
revoke all on function public.claim_due_ai_scheduled_tasks(integer) from public, anon, authenticated;
grant execute on function public.claim_due_ai_scheduled_tasks(integer) to service_role;
