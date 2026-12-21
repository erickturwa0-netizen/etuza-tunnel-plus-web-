alter table public.whatsapp_linked_devices
  add column if not exists emergency_stop boolean not null default false;
