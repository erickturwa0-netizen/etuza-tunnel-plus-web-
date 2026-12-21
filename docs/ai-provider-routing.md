# ETUZA AI provider routing: AimiChat + automatic fallback

## Decision

ETUZA AI supports two text providers:

- The existing ETUZA-configured provider remains the primary provider for code, technical work, research/current information, mathematics/data analysis, tools/connectors/agents and long prompts.
- AimiChat is used first by ETUZA Auto for ordinary conversation, writing, translation and explanations.
- If the selected first provider fails or returns an unusable response, ETUZA AI tries the other configured provider once.
- Explicit model selections use the existing configured provider first; AimiChat is the fallback when its server secret is configured.
- Image/vision requests continue to use the existing NVIDIA vision route. AimiChat is not used for image requests.

The router is deliberately a small deterministic intent classifier, not an LLM call. This avoids spending an extra provider request just to choose a provider.

## AimiChat setup

1. Create an AimiChat API key from the AimiChat account's API-key settings.
2. In the Vercel project for etuza-tunnel-plus-web, add the server-only environment variable AIMICHAT_API_KEY.
3. Set the secret for the intended Vercel environments and redeploy.
4. In ETUZA Tunnel Plus → ETUZA AI admin settings, enable etuza-auto and select it as the default model to use automatic routing.

Never put this API key in Flutter, browser JavaScript, GitHub, a public URL, or Notion. The API key is read only by the server route.

AimiChat documents POST https://aimichat.app/v1/chat/completions, Bearer authentication, JSON messages, optional SSE, and a 2,000-token maximum response. The key's configured quality tier and the user's AimiChat credit quota control the AimiChat side. ETUZA AI uses non-streaming requests and caps each AimiChat response at 1,800 tokens.

## Uploaded PHP file

The supplied api.php calls AimiChat's website-internal /api/chat-v2 flow, performs Firebase anonymous sign-up, and accepts credentials through query parameters. ETUZA AI does not deploy that script. It uses the documented public /v1/chat/completions API from the existing authenticated ETUZA backend instead.

## Limits

- AimiChat API key/credit availability is required. If AIMICHAT_API_KEY is absent, ETUZA Auto continues using the existing provider.
- AimiChat's documented API key flow supports basic chat mode; advanced tools, website browsing, file/vision handling and ETUZA connector execution remain on their existing paths.
- The API documents a maximum of 10 requests/minute per key and a credit allowance tied to the AimiChat plan. The AimiChat quota is separate from ETUZA usage logs.
- Fallback can change the model/provider used for one response. The API response and ETUZA usage log report the provider/model that actually answered.
