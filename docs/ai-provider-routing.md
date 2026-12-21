# Automatic AI provider routing

The Android app already sends normal chat messages to the ETUZA AI gateway (api/ai-chat). This gateway now supports optional AimiChat routing without putting Aimi credentials in the APK.

## Enable AimiChat

Set these as server-only Vercel environment variables on the ETUZA Tunnel Plus project:

- AIMICHAT_ENABLED=true
- Either AIMI_BEARER_TOKEN (and AIMI_USER_ID if the token has no sub/user_id claim), or AIMI_FIREBASE_API_KEY from the supplied PHP configuration.
- Optional: AIMI_MODEL_QUALITY (defaults to claude-4.5-sonnet).

Do not set any of these in Flutter, a VITE_ variable, public client config, or GitHub source. The Firebase-key path creates one anonymous Firebase session per warm server instance and reuses it until expiry. A token supplied directly is never refreshed by this adapter.

## Routing and fallback

- Ordinary chat, translation and simple writing use AimiChat first when it is enabled.
- Coding, research, up-to-date information, calculations, files/images, security and tool/connector tasks stay on the configured primary provider first.
- If the first provider returns an HTTP error, invalid response, timeout or empty reply, the gateway tries the other available provider once.
- Image requests continue to use the existing NVIDIA vision route; they are not sent to AimiChat.
- ETUZA_AUTO_MODEL_ROUTING=false disables task-based ordering.
- ETUZA_PROVIDER_FALLBACK=false disables the one-time alternate-provider retry.

Provider attempts are logged separately in ai_usage_logs with provider, model, status, latency and character counts. Prompt bodies and provider credentials are not logged.

## Compatibility and status

The Aimi adapter mirrors the aimichat.app/api/chat-v2 flow in the supplied PHP file and parses JSON or server-sent-event responses. This is an undocumented web-app endpoint, not a published stable API contract. AimiChat may change or restrict it; enable it only where you have permission to use the service. When the Aimi environment variables are absent, ETUZA keeps using its existing configured provider with no behavior change.
