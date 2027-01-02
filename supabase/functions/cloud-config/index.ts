import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: corsHeaders });
}

function parseUuid(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const uuid = value.trim();
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(uuid)
    ? uuid
    : null;
}

function isKeyVerifier(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43,64}$/.test(value);
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "METHOD_NOT_ALLOWED" }, 405);

  try {
    const url = Deno.env.get("SUPABASE_URL");
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!url || !anonKey || !serviceKey) return json({ error: "SERVER_NOT_CONFIGURED" }, 500);

    const authorization = req.headers.get("Authorization");
    if (!authorization?.toLowerCase().startsWith("bearer ")) {
      return json({ error: "AUTH_REQUIRED" }, 401);
    }

    const userClient = createClient(url, anonKey, {
      global: { headers: { Authorization: authorization } },
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
    const { data: userData, error: userError } = await userClient.auth.getUser();
    if (userError || !userData.user) return json({ error: "AUTH_REQUIRED" }, 401);

    const admin = createClient(url, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") return json({ error: "INVALID_BODY" }, 400);

    if (body.action === "create") {
      const encryptedPayload = body.encryptedPayload;
      const keyVerifier = body.keyVerifier;
      const importLimit = body.importLimit;
      const expiresInSeconds = body.expiresInSeconds;

      if (typeof encryptedPayload !== "string" ||
          !encryptedPayload.startsWith("vpn://") ||
          encryptedPayload.length > 131072) {
        return json({ error: "INVALID_ENCRYPTED_CONFIG" }, 400);
      }
      if (!isKeyVerifier(keyVerifier)) return json({ error: "INVALID_LINK_KEY" }, 400);
      if (importLimit !== null &&
          (!Number.isInteger(importLimit) || importLimit < 1 || importLimit > 1000)) {
        return json({ error: "INVALID_IMPORT_LIMIT" }, 400);
      }
      if (!Number.isInteger(expiresInSeconds) ||
          expiresInSeconds < 60 || expiresInSeconds > 2592000) {
        return json({ error: "INVALID_EXPIRY" }, 400);
      }

      const expiresAt = new Date(Date.now() + expiresInSeconds * 1000).toISOString();
      const { data, error } = await admin
        .from("cloud_config_links")
        .insert({
          creator_id: userData.user.id,
          encrypted_payload: encryptedPayload,
          key_verifier: keyVerifier,
          import_limit: importLimit,
          expires_at: expiresAt,
        })
        .select("id, expires_at, import_limit")
        .single();

      if (error || !data) return json({ error: "CREATE_FAILED" }, 500);
      return json({
        id: data.id,
        expiresAt: data.expires_at,
        importLimit: data.import_limit,
      }, 201);
    }

    if (body.action === "fetch") {
      const id = parseUuid(body.id);
      const keyVerifier = body.keyVerifier;
      if (!id || !isKeyVerifier(keyVerifier)) return json({ error: "INVALID_LINK" }, 400);

      const { data, error } = await admin
        .rpc("read_cloud_config_link", { p_id: id, p_key_verifier: keyVerifier });

      if (error) return json({ error: "FETCH_FAILED" }, 500);
      const row = Array.isArray(data) ? data[0] : null;
      if (!row?.encrypted_payload) {
        return json({ error: "LINK_EXPIRED_USED_OR_REVOKED" });
      }
      return json({ encryptedPayload: row.encrypted_payload });
    }

    if (body.action === "claim") {
      const id = parseUuid(body.id);
      const keyVerifier = body.keyVerifier;
      if (!id || !isKeyVerifier(keyVerifier)) return json({ error: "INVALID_LINK" }, 400);

      const { data, error } = await admin
        .rpc("claim_cloud_config_link", { p_id: id, p_key_verifier: keyVerifier });

      if (error) return json({ error: "IMPORT_FAILED" }, 500);
      const row = Array.isArray(data) ? data[0] : null;
      if (!row) return json({ error: "LINK_EXPIRED_USED_OR_REVOKED" });
      return json({
        remainingImports: row.remaining_imports,
        expiresAt: row.expires_at,
      });
    }

    return json({ error: "UNKNOWN_ACTION" }, 400);
  } catch {
    return json({ error: "UNEXPECTED_SERVER_ERROR" }, 500);
  }
});
