create table if not exists public.hub_media_events (
  id uuid primary key default gen_random_uuid(),
  content_id uuid references public.hub_content(id) on delete set null,
  content_title text not null,
  device_id text not null check (char_length(device_id) between 8 and 128),
  device_label text not null default 'Android device',
  action text not null check (action in ('stream', 'download')),
  event_day date not null default ((now() at time zone 'utc')::date),
  occurred_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);

create unique index if not exists hub_media_events_daily_unique_idx
  on public.hub_media_events (content_id, device_id, action, event_day);
create index if not exists hub_media_events_recent_idx
  on public.hub_media_events (occurred_at desc);

alter table public.hub_media_events enable row level security;
revoke all on table public.hub_media_events from anon, authenticated;
grant all on table public.hub_media_events to service_role;
