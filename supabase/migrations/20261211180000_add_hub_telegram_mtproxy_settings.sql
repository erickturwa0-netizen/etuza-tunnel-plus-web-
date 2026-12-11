alter table public.hub_telegram_settings
  add column if not exists proxy_enabled boolean not null default false,
  add column if not exists proxy_host text,
  add column if not exists proxy_port integer,
  add column if not exists proxy_secret_enc text;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'hub_telegram_settings_proxy_port_check'
      and conrelid = 'public.hub_telegram_settings'::regclass
  ) then
    alter table public.hub_telegram_settings
      add constraint hub_telegram_settings_proxy_port_check
      check (proxy_port is null or proxy_port between 1 and 65535);
  end if;
end
$$;
