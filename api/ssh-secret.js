import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { lookup } from "node:dns/promises";
import ssh2 from "ssh2";
import { createClient } from "@supabase/supabase-js";

const { Client } = ssh2;
export const config = { maxDuration: 60 };

function reply(res, status, body) {
  res.setHeader("Cache-Control", "no-store, private");
  res.setHeader("Vary", "Authorization");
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

function validHost(value) {
  const host = String(value || "").trim();
  if (!host || host.length > 253 || /\s/.test(host) || !/^[a-z0-9.:-]+$/i.test(host)) return false;
  const lower = host.toLowerCase();
  if (lower === "localhost" || lower.endsWith(".localhost") || lower === "metadata.google.internal") return false;
  if (lower === "0.0.0.0" || lower === "::" || lower === "::1" || lower.startsWith("127.")) return false;
  if (lower.startsWith("169.254.")) return false;
  if (isIP(lower) === 4) {
    const first = Number(lower.split(".")[0]);
    if (first === 0 || first >= 224) return false;
  }
  return true;
}

function safeServer(server) {
  return {
    id: server.id,
    name: server.name,
    host: server.host,
    ssh_port: server.ssh_port,
    ssh_username: server.ssh_username,
    notes: server.notes,
    bandwidth_quota_gb: server.bandwidth_quota_gb == null ? null : Number(server.bandwidth_quota_gb),
    traffic_month: server.traffic_month,
    traffic_used_bytes: Number(server.traffic_used_bytes || 0),
    last_tested_at: server.last_tested_at,
    last_test_status: server.last_test_status,
    last_test_error: server.last_test_error,
    host_fingerprint: server.host_fingerprint,
    created_at: server.created_at,
    updated_at: server.updated_at,
  };
}

function isPublicAddress(address) {
  const family = isIP(address);
  const ip = String(address || "").toLowerCase();

  if (family === 4) {
    const parts = ip.split(".").map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 192 && b === 0) return false;
    if (a === 192 && b === 2) return false;
    if (a === 198 && (b === 18 || b === 19 || b === 51)) return false;
    if (a === 203 && b === 0 && parts[2] === 113) return false;
    return true;
  }

  if (family === 6) {
    if (ip === "::" || ip === "::1" || ip.startsWith("fe8") || ip.startsWith("fe9") ||
        ip.startsWith("fea") || ip.startsWith("feb") || ip.startsWith("fc") ||
        ip.startsWith("fd") || ip.startsWith("ff")) return false;
    if (ip.startsWith("::ffff:")) {
      const mapped = ip.slice(7);
      return isIP(mapped) === 4 && isPublicAddress(mapped);
    }
    return true;
  }
  return false;
}

async function resolvePublicHost(host) {
  const input = String(host || "").trim();
  if (isIP(input)) {
    if (!isPublicAddress(input)) throw new Error("SSH Manager inaruhusu VPS IP za public pekee.");
    return input;
  }
  const addresses = await lookup(input, { all: true, verbatim: true });
  if (!addresses.length || addresses.some((entry) => !isPublicAddress(entry.address))) {
    throw new Error("Hostname lazima ielekee kwenye public IP pekee. Local/private IP zimezuiwa.");
  }
  return addresses[0].address;
}

async function sshConnect(server, password) {
  const resolvedHost = await resolvePublicHost(server.host);
  return new Promise((resolve, reject) => {
    const client = new Client();
    let settled = false;
    let fingerprint = "";
    const expectedFingerprint = String(server.host_fingerprint || "").trim();

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };

    const timer = setTimeout(() => {
      client.end();
      finish(reject, new Error("SSH connection timed out. Check VPS IP, SSH port, and firewall."));
    }, 15000);

    client.on("error", (error) => finish(reject, error));
    client.once("ready", () => finish(resolve, { client, fingerprint }));

    client.connect({
      host: resolvedHost,
      port: Number(server.ssh_port) || 22,
      username: server.ssh_username,
      password,
      readyTimeout: 14000,
      keepaliveInterval: 5000,
      keepaliveCountMax: 2,
      hostVerifier: (key) => {
        fingerprint = "SHA256:" + createHash("sha256").update(key).digest("base64").replace(/=+$/, "");
        return !expectedFingerprint || expectedFingerprint === fingerprint;
      },
    });
  });
}

function execCommand(client, command, timeoutMs = 9000) {
  return new Promise((resolve, reject) => {
    client.exec(command, { pty: false }, (error, stream) => {
      if (error) return reject(error);
      let stdout = "";
      let stderr = "";
      let finished = false;
      const timer = setTimeout(() => {
        if (finished) return;
        finished = true;
        try { stream.close(); } catch {}
        reject(new Error("VPS command timed out"));
      }, timeoutMs);

      stream.on("data", (chunk) => {
        if (stdout.length < 18000) stdout += chunk.toString("utf8").slice(0, 18000 - stdout.length);
      });
      stream.stderr.on("data", (chunk) => {
        if (stderr.length < 4000) stderr += chunk.toString("utf8").slice(0, 4000 - stderr.length);
      });
      stream.on("error", (streamError) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        reject(streamError);
      });
      stream.on("close", (code) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        resolve({ stdout: stdout.trim(), stderr: stderr.trim(), code: Number(code ?? 0) });
      });
    });
  });
}

function parseNumbers(output, count) {
  const values = String(output || "").trim().split(/\s+/).map(Number);
  return Array.from({ length: count }, (_, index) => Number.isFinite(values[index]) ? values[index] : 0);
}

async function inspectServer(db, server) {
  let connection;
  try {
    const password = decryptSecret(server.ssh_password_enc);
    const connected = await sshConnect(server, password);
    connection = connected.client;

    const commands = await Promise.all([
      execCommand(connection, "hostname 2>/dev/null || uname -n"),
      execCommand(connection, "uname -s"),
      execCommand(connection, "printf '%s ' \"$(nproc 2>/dev/null || echo 1)\"; awk '/MemTotal:/ {t=$2} /MemAvailable:/ {a=$2} END {printf \"%.0f %.0f\",t*1024,a*1024}' /proc/meminfo"),
      execCommand(connection, "df -P -B1 / 2>/dev/null | awk 'NR==2 {print $2, $3, $4, $5}'"),
      execCommand(connection, "awk '{print int($1)}' /proc/uptime; awk '{print $1, $2, $3}' /proc/loadavg"),
      execCommand(connection, "iface=$(ip -o route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i==\"dev\"){print $(i+1);exit}}'); if [ -z \"$iface\" ]; then iface=$(ls /sys/class/net 2>/dev/null | grep -v '^lo$' | head -n1); fi; if [ -n \"$iface\" ]; then printf '%s ' \"$iface\"; cat \"/sys/class/net/$iface/statistics/rx_bytes\" 2>/dev/null; cat \"/sys/class/net/$iface/statistics/tx_bytes\" 2>/dev/null; fi"),
      execCommand(connection, "getent passwd | awk -F: '($3 == 0 || $3 >= 1000) && $7 !~ /(nologin|false)$/ {printf \"%s|%s|%s|%s\\n\", $1,$3,$6,$7}' | head -n 60"),
      execCommand(connection, "who 2>/dev/null | head -n 30"),
      execCommand(connection, "for s in sshd ssh nginx apache2 docker mysql mariadb redis-server postgresql; do command -v systemctl >/dev/null 2>&1 || break; v=$(systemctl is-active \"$s\" 2>/dev/null || true); [ -n \"$v\" ] && printf '%s:%s\\n' \"$s\" \"$v\"; done"),
    ]);

    const [hostname, os, cpuMemory, disk, uptimeLoad, network, users, onlineUsers, services] = commands;
    if (cpuMemory.code !== 0 || disk.code !== 0) throw new Error("Could not read VPS resource statistics. Check SSH account permissions.");

    const [cpuCores, ramTotalBytes, ramAvailableBytes] = parseNumbers(cpuMemory.stdout, 3);
    const [diskTotalBytes, diskUsedBytes, diskAvailableBytes] = parseNumbers(disk.stdout, 3);
    const diskPercent = Number(String(disk.stdout).trim().split(/\s+/)[3]?.replace("%", "")) || 0;
    const uptimeParts = uptimeLoad.stdout.split(/\s+/);
    const uptimeSeconds = Number(uptimeParts[0]) || 0;
    const load = uptimeParts.slice(1, 4).map((value) => Number(value) || 0);

    const netParts = network.stdout.split(/\s+/).filter(Boolean);
    const networkInterface = netParts[0] || "";
    const rxBytes = Number(netParts[1]) || 0;
    const txBytes = Number(netParts[2]) || 0;
    const networkTotalBytes = rxBytes + txBytes;

    const userAccounts = users.stdout.split("\n").filter(Boolean).map((line) => {
      const [username, uid, home, shell] = line.split("|");
      return { username, uid: Number(uid) || 0, home: home || "", shell: shell || "" };
    });
    const onlineUserRows = onlineUsers.stdout.split("\n").filter(Boolean).slice(0, 30);
    const serviceRows = services.stdout.split("\n").filter(Boolean);
    const serviceStates = {};
    for (const line of serviceRows) {
      const separator = line.indexOf(":");
      if (separator > 0) serviceStates[line.slice(0, separator)] = line.slice(separator + 1);
    }

    const month = new Date().toISOString().slice(0, 7);
    const previousMonth = server.traffic_month;
    const previousUsed = Number(server.traffic_used_bytes || 0);
    const previousNetwork = server.last_network_bytes == null ? null : Number(server.last_network_bytes);
    let trafficUsedBytes = previousUsed;
    if (previousMonth !== month || previousNetwork === null) {
      trafficUsedBytes = 0;
    } else if (networkTotalBytes >= previousNetwork) {
      trafficUsedBytes += networkTotalBytes - previousNetwork;
    } else {
      // Interface counters reset after a reboot.
      trafficUsedBytes += networkTotalBytes;
    }
    const quotaBytes = server.bandwidth_quota_gb == null ? null : Math.round(Number(server.bandwidth_quota_gb) * 1024 * 1024 * 1024);
    const trafficRemainingBytes = quotaBytes == null ? null : Math.max(0, quotaBytes - trafficUsedBytes);
    const trafficUpdate = {
      traffic_month: month,
      traffic_used_bytes: trafficUsedBytes,
      last_network_bytes: networkTotalBytes,
      last_tested_at: new Date().toISOString(),
      last_test_status: "ok",
      last_test_error: null,
      host_fingerprint: server.host_fingerprint || connected.fingerprint,
      updated_at: new Date().toISOString(),
    };
    const { error: updateError } = await db.from("ssh_managed_servers")
      .update(trafficUpdate)
      .eq("id", server.id);
    if (updateError) throw new Error("Metrics read, but could not save usage sample: " + updateError.message);

    return {
      ok: true,
      serverId: server.id,
      hostname: hostname.stdout || server.host,
      os: os.stdout.replace(/^['"]|['"]$/g, "") || "Unknown OS",
      cpuCores,
      load,
      ramTotalBytes,
      ramAvailableBytes,
      ramUsedBytes: Math.max(0, ramTotalBytes - ramAvailableBytes),
      diskTotalBytes,
      diskUsedBytes,
      diskAvailableBytes,
      diskPercent,
      uptimeSeconds,
      networkInterface,
      rxBytes,
      txBytes,
      networkTotalBytes,
      trafficMonth: month,
      trafficUsedBytes,
      trafficQuotaBytes: quotaBytes,
      trafficRemainingBytes,
      trafficRemainingGb: trafficRemainingBytes == null ? null : trafficRemainingBytes / (1024 ** 3),
      quotaUsedPercent: quotaBytes == null || quotaBytes <= 0 ? null : Math.min(100, (trafficUsedBytes / quotaBytes) * 100),
      userAccounts,
      onlineUsers: onlineUserRows,
      services: serviceStates,
      hostFingerprint: server.host_fingerprint || connected.fingerprint,
      fingerprintPinned: Boolean(server.host_fingerprint),
      sampledAt: trafficUpdate.last_tested_at,
    };
  } finally {
    if (connection) {
      try { connection.end(); } catch {}
    }
  }
}

async function handleManager(req, res, client, user) {
  const action = String(req.method === "GET" ? req.query?.action || "list" : req.body?.action || "").trim();

  if (req.method === "GET" && action === "list") {
    const { data, error } = await client.from("ssh_managed_servers")
      .select("id,name,host,ssh_port,ssh_username,notes,bandwidth_quota_gb,traffic_month,traffic_used_bytes,last_tested_at,last_test_status,last_test_error,host_fingerprint,created_at,updated_at")
      .order("created_at", { ascending: false });
    if (error) return reply(res, 400, { error: "Could not load saved VPS entries" });
    return reply(res, 200, { servers: (data || []).map(safeServer) });
  }

  if (req.method === "POST" && action === "save") {
    const body = req.body || {};
    const id = String(body.id || "").trim();
    const name = String(body.name || "").trim();
    const host = String(body.host || "").trim();
    const sshPort = Number(body.ssh_port || 22);
    const username = String(body.ssh_username || "").trim();
    const password = typeof body.password === "string" ? body.password : "";
    const notes = String(body.notes || "").trim();
    const quotaRaw = body.bandwidth_quota_gb;
    const quota = quotaRaw === "" || quotaRaw == null ? null : Number(quotaRaw);

    if (!name || name.length > 80) return reply(res, 400, { error: "Server name is required (maximum 80 characters)." });
    if (!validHost(host)) return reply(res, 400, { error: "Weka IP/hostname halali ya VPS. Localhost na metadata addresses haziruhusiwi." });
    if (!Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535) return reply(res, 400, { error: "SSH port must be between 1 and 65535." });
    if (!username || username.length > 128 || /[\r\n\0]/.test(username)) return reply(res, 400, { error: "SSH username is invalid." });
    if (password && Buffer.byteLength(password, "utf8") > 4096) return reply(res, 400, { error: "SSH password is too long." });
    if (notes.length > 500) return reply(res, 400, { error: "Notes must be 500 characters or fewer." });
    if (quota !== null && (!Number.isFinite(quota) || quota < 0 || quota > 100000000)) return reply(res, 400, { error: "Bandwidth quota must be a valid GB number." });
    if (!id && !password) return reply(res, 400, { error: "SSH password is required for a new VPS." });

    let passwordEnc;
    if (password) {
      try { passwordEnc = encryptSecret(password); }
      catch { return reply(res, 500, { error: "SSH password encryption is not configured." }); }
    }
    const payload = {
      name, host, ssh_port: sshPort, ssh_username: username,
      notes: notes || null, bandwidth_quota_gb: quota,
      updated_at: new Date().toISOString(),
      ...(passwordEnc ? { ssh_password_enc: passwordEnc } : {}),
    };

    if (id) {
      const { data, error } = await client.from("ssh_managed_servers")
        .update(payload).eq("id", id).select("id").maybeSingle();
      if (error) return reply(res, 400, { error: "Could not update VPS entry." });
      if (!data) return reply(res, 404, { error: "VPS entry was not found." });
    } else {
      const { error } = await client.from("ssh_managed_servers")
        .insert({ ...payload, created_by: user.id })
        .select("id").single();
      if (error) return reply(res, 400, { error: "Could not save VPS entry." });
    }
    return reply(res, 200, { ok: true });
  }

  if (req.method === "POST" && action === "delete") {
    const id = String(req.body?.id || "").trim();
    if (!id) return reply(res, 400, { error: "VPS id is required." });
    const { data, error } = await client.from("ssh_managed_servers")
      .delete().eq("id", id).select("id").maybeSingle();
    if (error) return reply(res, 400, { error: "Could not delete VPS entry." });
    if (!data) return reply(res, 404, { error: "VPS entry was not found." });
    return reply(res, 200, { ok: true });
  }

  if (req.method === "POST" && action === "inspect") {
    const id = String(req.body?.id || "").trim();
    if (!id) return reply(res, 400, { error: "VPS id is required." });
    const { data: server, error } = await client.from("ssh_managed_servers")
      .select("id,name,host,ssh_port,ssh_username,ssh_password_enc,bandwidth_quota_gb,traffic_month,traffic_used_bytes,last_network_bytes,host_fingerprint")
      .eq("id", id).maybeSingle();
    if (error || !server) return reply(res, 404, { error: "VPS entry was not found." });

    try {
      const metrics = await inspectServer(client, server);
      return reply(res, 200, { metrics });
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : "SSH connection failed";
      await client.from("ssh_managed_servers").update({
        last_tested_at: new Date().toISOString(),
        last_test_status: "error",
        last_test_error: String(message).slice(0, 300),
      }).eq("id", id);
      const status = /timed out|authentication|host denied|verification failed|connection refused|ENOTFOUND|EHOSTUNREACH|ECONNREFUSED/i.test(message) ? 502 : 500;
      return reply(res, status, { error: message.slice(0, 300) });
    }
  }

  return reply(res, 400, { error: "Unsupported SSH Manager action." });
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
  const scope = req.method === "GET" ? req.query?.scope : req.body?.scope;
  if (scope === "manager") {
    if (!isAdmin) return reply(res, 403, { error: "Admin access required" });
    return handleManager(req, res, client, userData.user);
  }
  const profileId = String(req.method === "GET" ? req.query.profileId || "" : req.body?.profileId || "");
  const secretTypeValue = req.method === "GET" ? req.query.secretType : req.body?.secretType;
  if (secretTypeValue && !["ssh", "slipstream_socks", "engine_config"].includes(secretTypeValue)) {
    return reply(res, 400, { error: "Unsupported secret type" });
  }
  const secretType = secretTypeValue === "slipstream_socks" ? "slipstream_socks" : secretTypeValue === "engine_config" ? "engine_config" : "ssh";
  const secretColumn = secretType === "slipstream_socks"
    ? "slipstream_socks_password_enc"
    : secretType === "engine_config" ? "engine_config_enc" : "ssh_password_enc";
  const secretLabel = secretType === "slipstream_socks" ? "SOCKS5" : secretType === "engine_config" ? "engine configuration" : "SSH";

  if (!profileId || profileId.length > 100) return reply(res, 400, { error: "Valid profileId is required" });

  if (req.method === "POST") {
    if (!isAdmin) return reply(res, 403, { error: "Admin access required" });
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    if (!password || Buffer.byteLength(password, "utf8") > (secretType === "engine_config" ? 1_048_576 : 4096)) return reply(res, 400, { error: secretLabel + " must be present and within the supported size limit" });
    if (secretType === "engine_config") {
      try { const config = JSON.parse(password); if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("invalid"); }
      catch { return reply(res, 400, { error: "Engine configuration must be a valid JSON object." }); }
    }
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
    const decrypted = decryptSecret(data[secretColumn]);
    return reply(res, 200, secretType === "engine_config" ? { config: JSON.parse(decrypted) } : { password: decrypted });
  } catch {
    return reply(res, 500, { error: "The stored " + secretLabel + " password could not be decrypted" });
  }
}
