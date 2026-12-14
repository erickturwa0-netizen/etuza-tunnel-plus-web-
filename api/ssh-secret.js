import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { createClient } from "@supabase/supabase-js";

function reply(res, status, body) {
  return res.status(status).json(body);
}

function getEncryptionKey() {
  const encoded = process.env.SSH_SECRET_ENCRYPTION_KEY || "";
  const key = Buffer.from(encoded, "base64");
  if (key.length !== 32) throw new Error("SSH secret encryption is not configured");
  return key;
}

function encryptSecret(plainText) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", getEncryptionKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(plainText, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ["v1", iv.toString("base64url"), ciphertext.toString("base64url"), tag.toString("base64url")].join(".");
}

function decryptSecret(value) {
  const [version, ivText, cipherText, tagText] = String(value || "").split(".");
  if (version !== "v1" || !ivText || !cipherText || !tagText) throw new Error("Stored secret format is invalid");
  const decipher = createDecipheriv("aes-256-gcm", getEncryptionKey(), Buffer.from(ivText, "base64url"));
  decipher.setAuthTag(Buffer.from(tagText, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(cipherText, "base64url")),
    decipher.final(),
  ]).toString("utf8");
}

export default async function handler(req, res) {
  if (!["GET", "POST", "DELETE"].includes(req.method || "")) {
    res.setHeader("Allow", "GET, POST, DELETE");
    return reply(res, 405, { error: "Method not allowed" });
  }

  const authorization = req.headers.authorization || "";
  const match = /^Bearer\s+(.+)$/i.exec(authorization);
  if (!match) return reply(res, 401, { error: "Sign in required" });

  const supabaseUrl = process.env.VITE_SUPABASE_URL;
  const publishableKey = process.env.VITE_SUPABASE_ANON_KEY;
  if (!supabaseUrl || !publishableKey) return reply(res, 500, { error: "Supabase server configuration is missing" });

  const accessToken = match[1];
  const client = createClient(supabaseUrl, publishableKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { headers: { Authorization: "Bearer " + accessToken } },
  });

  const { data: userData, error: authError } = await client.auth.getUser(accessToken);
  if (authError || !userData.user) return reply(res, 401, { error: "Session is invalid or expired" });
  const isAdmin = userData.user.app_metadata?.role === "admin";
  const profileId = String(req.method === "GET" ? req.query.profileId || "" : req.body?.profileId || "");
  const secretTypeValue = req.method === "GET" ? req.query.secretType : req.body?.secretType;
  const secretType = secretTypeValue === "slipstream_socks" ? "slipstream_socks" : "ssh";
  const secretColumn = secretType === "slipstream_socks" ? "slipstream_socks_password_enc" : "ssh_password_enc";
  const secretLabel = secretType === "slipstream_socks" ? "SOCKS5" : "SSH";

  if (!profileId || profileId.length > 100) return reply(res, 400, { error: "Valid profileId is required" });

  if (req.method === "POST") {
    if (!isAdmin) return reply(res, 403, { error: "Admin access required" });
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    if (!password || Buffer.byteLength(password, "utf8") > 4096) return reply(res, 400, { error: secretLabel + " password must be between 1 and 4096 UTF-8 bytes" });
    let encrypted;
    try {
      encrypted = encryptSecret(password);
    } catch {
      return reply(res, 500, { error: "SSH encryption is not configured correctly" });
    }
    const { data, error } = await client
      .from("server_profiles")
      .update({ [secretColumn]: encrypted, updated_at: new Date().toISOString() })
      .eq("id", profileId)
      .select("id")
      .maybeSingle();
    if (error) return reply(res, 400, { error: "Could not securely save the " + secretLabel + " password" });
    if (!data) return reply(res, 404, { error: "Profile not found or admin access denied" });
    return reply(res, 200, { ok: true });
  }

  if (req.method === "GET" && !isAdmin) return reply(res, 403, { error: "Admin access required" });

  if (req.method === "DELETE") {
    if (!isAdmin) return reply(res, 403, { error: "Admin access required" });
    const { data, error } = await client
      .from("server_profiles")
      .update({ [secretColumn]: null, updated_at: new Date().toISOString() })
      .eq("id", profileId)
      .select("id")
      .maybeSingle();
    if (error) return reply(res, 400, { error: "Could not clear the " + secretLabel + " password" });
    if (!data) return reply(res, 404, { error: "Profile not found or admin access denied" });
    return reply(res, 200, { ok: true });
  }

  const { data, error } = await client
    .from("server_profiles")
    .select(secretColumn)
    .eq("id", profileId)
    .maybeSingle();
  if (error) return reply(res, 400, { error: "Could not read the SSH configuration" });
  if (!data || !data[secretColumn]) return reply(res, 404, { error: "No " + secretLabel + " password is saved for this profile" });
  try {
    return reply(res, 200, { password: decryptSecret(data[secretColumn]) });
  } catch {
    return reply(res, 500, { error: "The stored " + secretLabel + " password could not be decrypted" });
  }
}
