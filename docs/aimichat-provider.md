# AimiChat fallback provider

ETUZA AI keeps its configured provider as the primary route. If that provider times out, returns an HTTP error, returns invalid JSON, or returns an empty reply, the gateway can use AimiChat as a text-only fallback.

## Configure the API key

1. Create an AimiChat API key from your AimiChat account settings. See https://aimichat.app/api-docs.
2. In the Vercel project for ETUZA Tunnel Plus Web, add the environment variable `AIMICHAT_API_KEY` with that key.
3. Apply it to the Production environment (and Preview only if you intend to test preview deployments), then redeploy.

The key is read only by the serverless API route. Do not add a `VITE_` prefix, put the key in Flutter, or commit a real key to Git.

## Request behavior

- Primary provider is tried first.
- AimiChat is called only when the primary text provider fails or returns no usable reply and `AIMICHAT_API_KEY` is configured.
- The integration uses `POST https://aimichat.app/v1/chat/completions`, Bearer authentication, non-streaming JSON, and at most 1,800 output tokens.
- Image and vision requests are not sent to this fallback. The published AimiChat API documentation describes the API key for basic Talk mode.
- Usage logs record `provider=aimichat` and `model=aimichat-api` when the fallback responds.
- If the key is absent, existing ETUZA behavior is unchanged.

AimiChat API usage consumes the account's credits and is subject to its rate limits and plan allowance. Check the AimiChat dashboard for the current quota.
