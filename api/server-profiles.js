import { createDecipheriv, createHash } from "node:crypto";
import { createClient } from "@supabase/supabase-js";

function reply(res, status, body) {
  res.setHeader("Cache-Control", "no-store, private");
  res.setHeader("Vary", "Authorization");
  return res.status(status).json(body);
}

function decryptSecret(value) {
  if (!value) return "";
  const key = Buffer.from(process.env.SSH_SECRET_ENCRYPTION_KEY || "", "base64");
  if (key.length !== 32) throw new Error("SSH secret encryption is not configured");
  const [version, ivText, cipherText, tagText] = String(value).split(".");
  if (version !== "v1" || !ivText || !cipherText || !tagText) throw new Error("Stored secret format is invalid");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivText, "base64url"));
  decipher.setAuthTag(Buffer.from(tagText, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(cipherText, "base64url")),
    decipher.final(),
  ]).toString("utf8");
}

export default async function handler(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return reply(res, 405, { error: "Method not allowed" });
  }
  const authorization = req.headers.authorization || "";
  const match = /^Bearer\s+(.+)$/i.exec(authorization);
  if (!match) return reply(res, 401, { error: "Sign in required" });

  const url = process.env.VITE_SUPABASE_URL;
  const key = process.env.VITE_SUPABASE_ANON_KEY;
  if (!url || !key) return reply(res, 500, { error: "Supabase configuration is missing" });

  const token = match[1];
  const client = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { headers: { Authorization: "Bearer " + token } },
  });
  const { data: auth, error: authError } = await client.auth.getUser(token);
  if (authError || !auth.user) return reply(res, 401, { error: "Session is invalid or expired" });

  // RLS permits ordinary authenticated users to read enabled profiles only.
  // This endpoint deliberately returns enabled profiles to VPN clients.
  const { data, error } = await client
    .from("server_profiles")
    .select("id,name,tunnel_type,host,port,ssh_port,domain,public_key,dns_transport,dns_resolver,ssh_username,ssh_password_enc,slipstream_connection_method,slipstream_socks_username,slipstream_socks_password_enc,vless_server_port,vless_ws_path,vless_tls,vless_sni,vless_uuid_enc,authoritative_mode,auto_tune,slipstream_keep_alive_interval,slipstream_idle_timeout_seconds,slipstream_congestion_control,slipstream_gso,enabled,access_code_required,access_grace_seconds,sort_order")
    .eq("enabled", true)
    .order("sort_order", { ascending: true });

  if (error) return reply(res, 403, { error: "Could not read enabled server profiles" });
  try {
    const profiles = (data || []).map((profile) => ({
      id: profile.id,
      name: profile.name,
      tunnel_type: profile.tunnel_type,
      host: profile.host,
      port: profile.port,
      ssh_port: profile.ssh_port || 22,
      domain: profile.domain,
      public_key: profile.public_key,
      dns_transport: profile.dns_transport,
      dns_resolver: profile.dns_resolver,
      ssh_username: profile.ssh_username,
      ssh_password: decryptSecret(profile.ssh_password_enc),
      slipstream_connection_method: profile.slipstream_connection_method || "ssh",
      slipstream_socks_username: profile.slipstream_socks_username || "",
      slipstream_socks_password: decryptSecret(profile.slipstream_socks_password_enc),
      // The VLESS outbound is carried by the DNSTT local TCP listener; clients must dial loopback.
      server_address: "127.0.0.1",
      server_port: profile.vless_server_port || 10086,
      uuid: profile.tunnel_type === "slowdns_vless" ? decryptSecret(profile.vless_uuid_enc) : "",
      network: "ws",
      ws_path: profile.vless_ws_path || "/vless",
      security: profile.vless_tls ? "tls" : "none",
      tls: Boolean(profile.vless_tls),
      sni: profile.vless_sni || "",
      authoritative_mode: profile.authoritative_mode,
      auto_tune: profile.auto_tune,
      slipstream_keep_alive_interval: profile.slipstream_keep_alive_interval || 5000,
      slipstream_idle_timeout_seconds: profile.slipstream_idle_timeout_seconds ?? 1800,
      slipstream_congestion_control: profile.slipstream_congestion_control || "bbr",
      slipstream_gso: Boolean(profile.slipstream_gso),
      enabled: profile.enabled,
      access_code_required: profile.access_code_required,
      access_grace_seconds: profile.access_grace_seconds,
      // Infer Halotel branding from the profile metadata or its known resolver IPs.
      logo_url: /halotel|169\.255\.187\.(57|58)/i.test([
        profile.name,
        profile.host,
        profile.domain,
        profile.dns_resolver,
      ].filter(Boolean).join(" "))
        ? "https://logos.hunter.io/halotel.co.tz"
        : null,
    }));
    // ETag lets the app skip downloading unchanged profiles and SSH secrets.
    // Authorization is part of the cache key; responses are never shared publicly.
    const responseBody = { profiles };
    const etag = '"' + createHash("sha256")
      .update(JSON.stringify(responseBody))
      .digest("base64url") + '"';
    res.setHeader("Cache-Control", "private, no-cache, must-revalidate");
    res.setHeader("Vary", "Authorization");
    res.setHeader("ETag", etag);
    if (req.headers["if-none-match"] === etag) {
      return res.status(304).end();
    }
    return res.status(200).json(responseBody);
  } catch {
    return reply(res, 500, { error: "A saved VPN credential could not be decrypted. Check the server encryption key." });
  }
}
