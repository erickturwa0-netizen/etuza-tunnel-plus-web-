# ETUZA TUNNEL PLUS — Web Admin

Admin dashboard for managing DNSTT + SSH, Slipstream + SSH, and Slow DNS + VLESS server profiles, viewing VPN sessions, and monitoring recorded traffic usage.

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
- SSH passwords, Slipstream SOCKS5 passwords, and VLESS UUIDs are encrypted in the Vercel server API using AES-256-GCM before being stored in `server_profiles`. The encryption key is the server-only `SSH_SECRET_ENCRYPTION_KEY`; never prefix it with `VITE_` and never expose it to browsers. Admins may save or rotate secrets; leaving a field blank while editing keeps the current value.
- VLESS UUIDs are stored only in `server_profiles.vless_uuid_enc`. The server-profiles API decrypts them only for enabled profiles and returns them to authenticated VPN clients over HTTPS. The API pins the VLESS address to `127.0.0.1`, uses WebSocket transport, and sends the saved local listener port, path, TLS and optional SNI.
- Profile records contain non-secret server settings and usernames/ports only; password and UUID secrets remain encrypted at rest.


## VPN app API

Authenticated VPN clients can retrieve enabled server profiles from:

`GET /api/server-profiles`

Send the signed-in Supabase access token as:

`Authorization: Bearer <access_token>`

The response contains the enabled profile fields and the SSH password decrypted only on the server for delivery over HTTPS to the authenticated client. The endpoint is not public; Supabase Auth and row-level security apply. Responses are marked `Cache-Control: no-store`.

For a single saved secret, the authenticated `GET /api/ssh-secret?profileId=<uuid>` endpoint is also available to admins. Admins can save/clear SSH, Slipstream SOCKS5, or VLESS UUID secrets using POST/DELETE on that endpoint with a JSON body containing `profileId` and `secretType` (`ssh`, `slipstream_socks`, or `vless_uuid`); POST also requires `password`.


## Device-bound Access Code Gate

The admin console includes an optional global connection gate. When enabled, an unapproved device receives a single persisted 60-second grace window; restarting the app does not reset that window. Admin-generated codes are SHA-256 hashed before storage, redeem once, bind to one Android device identifier, and grant access for the selected duration. Unredeemed codes expire after 24 hours. The mobile app polls the policy endpoint and disconnects when the grace period or approved access expires.

The gate is enforced by the official ETUZA app. For strong protection against modified clients or users extracting shared SSH credentials, configure unique per-device SSH accounts or server-side authorization/quotas on the SSH/Slipstream server as well.


## ETUZA HUB module

The admin console now includes a separate **ETUZA HUB** navigation section under the existing admin sign-in. HUB records are isolated from VPN tables and use their own tables:

- `hub_content` — movies/files catalogue and media metadata
- `hub_access_codes` — hashed access codes, duration, device limit and revocation
- `hub_device_access` — per-device activation and expiry
- `hub_access_attempts` — failed-code attempt throttling

Storage is also separate: `hub-covers` is a public-read cover bucket with admin-only uploads, while `hub-media` is private and served to authorized devices through short-lived signed URLs.

The Android app calls the Supabase Edge Function `hub-api`:
- `GET /functions/v1/hub-api/catalog` — published metadata only; media URLs are not exposed.
- `POST /functions/v1/hub-api/verify` — validates the access code and device, then returns a temporary media URL.

The HUB API is independent of the VPN app endpoints. Admin access uses the existing Supabase Auth session and the existing `app_metadata.role = admin` authorization claim. Do not put the Supabase service-role key in the browser or Android app.

External Telegram links may not support direct playback or seeking. For reliable seeking, use a direct media source or a suitable authorized streaming proxy. Large uploads may be limited by the Supabase Storage plan.


## SOCKS5 Proxy Pool

The admin console includes a **SOCKS5 Proxy Pool** page. Admins upload a TXT file with one proxy per line (host:port, socks5://host:port, or socks5://username:password@host:port). The server validates, normalizes, deduplicates, encrypts credentials with AES-256-GCM, and tests proxies using a SOCKS5 CONNECT followed by a verified TLS/HTTPS request to example.com:443.

Only proxies that pass the complete test are returned by the authenticated GET /api/socks5-proxy-pool app endpoint. Failed proxies are immediately excluded from the app pool. The scan endpoint is designed to be triggered by Supabase Cron every 15 minutes (using pg_cron + pg_net and a secret stored in Supabase Vault). The scheduler extensions are enabled; the recurring job itself still needs approval before activation. A proxy that remains continuously unhealthy for 72 hours is marked removed. A successful scan resets the failure streak.

### Additional server-only environment variables

- SUPABASE_SERVICE_ROLE_KEY — already used by the server API; server-side only.
- SOCKS5_SECRET_ENCRYPTION_KEY — base64-encoded 32-byte key for AES-256-GCM proxy credentials; server-side only.
- CRON_SECRET — random secret used to authorize the Vercel Cron scan endpoint; server-side only.

The two SOCKS5-specific secrets have been added to the Vercel project environments. Never add them to VITE_* variables or expose them to the browser. Apply the migration in supabase/migrations/20261213130000_create_socks5_proxy_pool.sql before uploading proxy lists.


## ETUZA AI chat research tools

The authenticated ETUZA AI chat agent can select these server-side tools automatically:

- `firecrawl_scrape` — Firecrawl v2 clean Markdown extraction. `FIRECRAWL_API_KEY` is optional for the limited keyless scrape endpoint; set it as a server-only Vercel environment variable for the account's higher limits.
- `crawl_website` — Crawlee CheerioCrawler for a bounded same-domain crawl (maximum 8 pages), with robots.txt support and public-host validation.
- `playwright_scrape` — Playwright over a remote Chrome DevTools Protocol browser. Configure `PLAYWRIGHT_CDP_URL` as a server-only Vercel environment variable to enable it. If it is absent, the chat agent can use the Android Browser Agent for interactive browser tasks.
- `web_search`, `github_search`, and `fetch_webpage` remain available for search and direct page reading.

The crawler and browser tools are read-only. They reject private/internal destinations and do not submit forms, send messages, publish content, or change account settings. Do not expose Firecrawl or browser endpoint credentials to the Android app.

## Personal messaging connector sessions

Supabase Auth must have **Allow anonymous sign-ins** enabled for the Android app. WhatsApp and Telegram sessions are tied to the authenticated Supabase user ID, including anonymous guest users. Telegram personal sessions are stored separately from the shared ETUZA HUB configuration/session; the shared HUB row is only used for app-level Telegram API credentials and defaults. Admin-only actions such as changing those shared API credentials and viewing privileged analytics remain admin-gated.
