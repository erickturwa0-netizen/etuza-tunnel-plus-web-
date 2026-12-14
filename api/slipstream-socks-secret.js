import { createCipheriv, randomBytes } from "node:crypto";
import { createClient } from "@supabase/supabase-js";

function reply(res, status, body) {
  res.setHeader("Cache-Control", "no-store, private");
  res.setHeader("Vary", "Authorization");
  return res.status(status).json(body);
}

function encryptSecret(plainText) {
  const key = Buffer.from(process.env.SSH_SECRET_ENCRYPTION_KEY || "", "base64");
  if (key.length !== 32) throw new Error("Secret encryption is not configured");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plainText, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), encrypted.toString("base64url"), cipher.getAuthTag().toString("base64url")].join(".");
}

export default async function handler(req, res) {
  if (!["POST", "DELETE"].includes(req.method || "")) {
    res.setHeader("Allow", "POST, DELETE");
    return reply(res, 405, { error: "Method not allowed" });
  }
  const match = /^Bearer\\s+(.+)$/i.exec(req.headers.authorization || "");
  if (!match) return reply(res, 401, { error: "Sign in required" });

  const url = process.env.VITE_SUPABASE_URL;
  const key = process.env.VITE_SUPABASE_ANON_KEY;
  if (!url || !key) return reply(res, 500, { error: "Supabase server configuration is missing" });

  const token = match[1];
  const client = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { headers: { Authorization: "Bearer " + token } },
  });
  const { data: auth, error: authError } = await client.auth.getUser(token);
  if (authError || !auth.user) return reply(res, 401, { error: "Session is invalid or expired" });
  if (auth.user.app_metadata?.role !== "admin") return reply(res, 403, { error: "Admin access required" });

  const profileId = String(req.body?.profileId || "");
  if (!profileId || profileId.length > 100) return reply(res, 400, { error: "Valid profileId is required" });

  let encrypted = null;
  if (req.method === "POST") {
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    if (!password || Buffer.byteLength(password, "utf8") > 4096) {
      return reply(res, 400, { error: "SOCKS5 password must be between 1 and 4096 UTF-8 bytes" });
    }
    try {
      encrypted = encryptSecret(password);
    } catch {
      return reply(res, 500, { error: "SOCKS5 password encryption is not configured correctly" });
    }
  }

  const { data, error } = await client
    .from("server_profiles")
    .update({ slipstream_socks_password_enc: encrypted, updated_at: new Date().toISOString() })
    .eq("id", profileId)
    .select("id")
    .maybeSingle();
  if (error) return reply(res, 400, { error: "Could not securely update the SOCKS5 password" });
  if (!data) return reply(res, 404, { error: "Profile not found or admin access denied" });
  return reply(res, 200, { ok: true });
}
