# ETUZA TUNNEL PLUS — Web Admin

Admin dashboard for managing DNSTT + SSH and Slipstream + SSH server profiles, viewing VPN sessions, and monitoring recorded traffic usage.

## Stack
- Vite + React + TypeScript
- Supabase Auth and Postgres
- Vercel deployment

## Required environment variables
Set these in Vercel (Project Settings → Environment Variables):

- VITE_SUPABASE_URL — Supabase project URL
- VITE_SUPABASE_ANON_KEY — Supabase publishable/anon key (never use the service-role key in the browser)

The Supabase project used by this app is the existing ETUZA TUNNEL PLUS project. The app expects the current public tables:
- server_profiles
- usage_daily
- vpn_sessions
- user_profiles

The server_profiles table also needs an integer ssh_port column (default 22). It was added to the connected database for this app.

## Run locally
1. Copy .env.example to .env.local.
2. Fill in the two public Supabase values.
3. Run npm install.
4. Run npm run dev.

## Security notes
- Admin access is checked from Supabase auth app_metadata.role = admin. Database RLS remains the final authorization layer.
- Never put a Supabase service-role/secret key in a VITE_ variable.
- The SSH password field is intentionally session-only and is not written to Postgres. Do not store SSH passwords as plain text in server_profiles. A server-side encrypted secrets vault is needed before persistent password storage can be enabled.
- Profile records contain non-secret server settings and the SSH username/port only.
