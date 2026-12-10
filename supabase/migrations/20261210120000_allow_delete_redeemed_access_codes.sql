-- Preserve device access history and expiry when an access code is deleted.
-- The code reference is optional after redemption; deleting a parent code must not
-- block deleting its server profile or remove the device's existing access row.
alter table public.vpn_device_access
  drop constraint if exists vpn_device_access_redeemed_code_id_fkey;

alter table public.vpn_device_access
  add constraint vpn_device_access_redeemed_code_id_fkey
  foreign key (redeemed_code_id)
  references public.vpn_access_codes(id)
  on delete set null;
