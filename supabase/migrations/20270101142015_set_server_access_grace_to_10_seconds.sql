-- ETUZA VPN: request the access code after 10 seconds for every server profile.
-- The 90-second entry window is enforced by the Android VPN foreground service.

ALTER TABLE public.server_profiles
  DROP CONSTRAINT IF EXISTS server_profiles_access_grace_seconds_check;

ALTER TABLE public.server_profiles
  ALTER COLUMN access_grace_seconds SET DEFAULT 10;

UPDATE public.server_profiles
SET access_grace_seconds = 10
WHERE access_grace_seconds IS DISTINCT FROM 10;

ALTER TABLE public.server_profiles
  ADD CONSTRAINT server_profiles_access_grace_seconds_check
  CHECK (access_grace_seconds >= 10 AND access_grace_seconds <= 10);
