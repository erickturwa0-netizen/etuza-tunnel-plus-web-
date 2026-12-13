import { createClient } from "@supabase/supabase-js";
import { createHash, createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import net from "node:net";
import tls from "node:tls";

export function supabaseAdmin() {
  const url = process.env.VITE_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Supabase server configuration is missing");
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}
export async function authenticate(req, adminOnly = true) {
  const token = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || "")?.[1];
  if (!token) return null;
  const url = process.env.VITE_SUPABASE_URL;
  const anon = process.env.VITE_SUPABASE_ANON_KEY;
  if (!url || !anon) return null;
  const client = createClient(url, anon, { auth: { persistSession: false, autoRefreshToken: false }, global: { headers: { Authorization: "Bearer " + token } } });
  const { data, error } = await client.auth.getUser(token);
  if (error || !data.user) return null;
  if (adminOnly && data.user.app_metadata?.role !== "admin") return null;
  return data.user;
}
function encryptionKey() {
  const key = Buffer.from(process.env.SOCKS5_SECRET_ENCRYPTION_KEY || "", "base64");
  if (key.length !== 32) throw new Error("SOCKS5_SECRET_ENCRYPTION_KEY must be a base64-encoded 32-byte key");
  return key;
}
export function encryptSecret(value) {
  if (!value) return null;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), encrypted.toString("base64url"), cipher.getAuthTag().toString("base64url")].join(".");
}
export function decryptSecret(value) {
  if (!value) return "";
  const [version, iv, data, tag] = String(value).split(".");
  if (version !== "v1" || !iv || !data || !tag) throw new Error("Invalid encrypted proxy credential");
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]).toString("utf8");
}
export function parseProxyLine(line) {
  const value = line.trim();
  if (!value || value.startsWith("#") || value.startsWith("//")) return null;
  let host, port, username = "", password = "";
  if (/^socks5h?:\/\//i.test(value)) {
    const url = new URL(value.replace(/^socks5h:/i, "socks5:"));
    if (url.protocol !== "socks5:" || !url.hostname) throw new Error("URL ya SOCKS5 si sahihi");
    host = url.hostname; port = Number(url.port || 1080);
    username = decodeURIComponent(url.username); password = decodeURIComponent(url.password);
  } else {
    const match = /^\[([^\]]+)\]:(\d+)$/.exec(value) || /^([^:\s]+):(\d+)$/.exec(value);
    if (!match) throw new Error("Tumia host:port au socks5://user:pass@host:port");
    host = match[1]; port = Number(match[2]);
  }
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Host au port si sahihi");
  if (username.length > 255 || password.length > 255) throw new Error("SOCKS5 username/password ni ndefu sana");
  return { host, port, username, password, fingerprint: createHash("sha256").update(host.toLowerCase()+":"+port+":"+username).digest("hex") };
}
function withTimeout(promise, ms, socket) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => { socket.destroy(); reject(new Error("Timeout")); }, ms); })]).finally(() => clearTimeout(timer));
}
function readExact(socket, length, timeoutMs = 5000) {
  return withTimeout(new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const onData = chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length >= length) { cleanup(); const extra = buffer.subarray(length); if (extra.length) socket.unshift(extra); resolve(buffer.subarray(0, length)); }
    };
    const onError = err => { cleanup(); reject(err); };
    const onClose = () => { cleanup(); reject(new Error("Proxy closed connection")); };
    const cleanup = () => { socket.off("data", onData); socket.off("error", onError); socket.off("close", onClose); };
    socket.on("data", onData); socket.once("error", onError); socket.once("close", onClose);
  }), timeoutMs, socket);
}
function writeSocket(socket, data) {
  return new Promise((resolve, reject) => socket.write(data, error => error ? reject(error) : resolve()));
}
async function socksConnect(proxy, targetHost, targetPort) {
  const socket = net.createConnection({ host: proxy.host, port: proxy.port });
  await withTimeout(new Promise((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); }), 6000, socket);
  await writeSocket(socket, Buffer.from(proxy.username || proxy.password ? [5,2,0,2] : [5,1,0]));
  const method = await readExact(socket, 2);
  if (method[0] !== 5 || method[1] === 255) throw new Error("SOCKS5 authentication method rejected");
  if (method[1] === 2) {
    const u = Buffer.from(proxy.username || ""), p = Buffer.from(proxy.password || "");
    if (!u.length || !p.length) throw new Error("Proxy inahitaji username/password");
    await writeSocket(socket, Buffer.concat([Buffer.from([1,u.length]),u,Buffer.from([p.length]),p]));
    const auth = await readExact(socket, 2);
    if (auth[1] !== 0) throw new Error("SOCKS5 authentication failed");
  } else if (method[1] !== 0) throw new Error("Unsupported SOCKS5 auth method");
  const host = Buffer.from(targetHost);
  const address = net.isIP(targetHost) === 4
    ? Buffer.concat([Buffer.from([1]),Buffer.from(targetHost.split(".").map(Number))])
    : Buffer.concat([Buffer.from([3,host.length]),host]);
  await writeSocket(socket, Buffer.concat([Buffer.from([5,1,0]),address,Buffer.from([targetPort >> 8,targetPort & 255])]));
  const head = await readExact(socket, 4);
  if (head[1] !== 0) throw new Error("SOCKS5 CONNECT rejected (code "+head[1]+")");
  const tailLength = head[3] === 1 ? 6 : head[3] === 4 ? 18 : head[3] === 3 ? (await readExact(socket,1))[0] + 2 : 0;
  if (!tailLength) throw new Error("Invalid SOCKS5 bind address");
  await readExact(socket, tailLength);
  return socket;
}
export async function testProxy(proxy) {
  const started = Date.now();
  let socket;
  try {
    socket = await socksConnect(proxy, "example.com", 443);
    const secure = tls.connect({ socket, servername: "example.com", rejectUnauthorized: true });
    await withTimeout(new Promise((resolve, reject) => { secure.once("secureConnect", resolve); secure.once("error", reject); }), 7000, secure);
    const response = await withTimeout(new Promise((resolve, reject) => {
      let text = "";
      secure.on("data", chunk => { text += chunk.toString("latin1"); const match = text.match(/^HTTP\/1\.[01] (\d{3})/); if (match) { secure.destroy(); resolve(Number(match[1])); } });
      secure.once("error", reject);
      secure.once("close", () => reject(new Error("HTTPS response ended early")));
      secure.write("GET / HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\nUser-Agent: ETUZA-Proxy-Health/1.0\r\n\r\n");
    }), 7000, secure);
    if (response < 200 || response >= 400) throw new Error("HTTPS test returned HTTP "+response);
    return { ok: true, latency_ms: Date.now()-started, reason: null };
  } catch (error) {
    if (socket) socket.destroy();
    return { ok: false, latency_ms: null, reason: String(error?.message || "Proxy test failed").slice(0,240) };
  }
}
export async function scanPending(limit = 40) {
  const db = supabaseAdmin();
  const { data, error } = await db.from("socks5_proxy_pool").select("*").in("status",["checking","alive","unhealthy"]).order("last_checked_at",{ascending:true,nullsFirst:true}).limit(limit);
  if (error) throw error;
  const now = new Date();
  const results = [];
  for (let i=0;i<(data || []).length;i+=8) {
    const batch = data.slice(i,i+8);
    const scanned = await Promise.all(batch.map(async row => {
      let result;
      try {
        result = await testProxy({host:row.host,port:row.port,username:decryptSecret(row.username_enc),password:decryptSecret(row.password_enc)});
      } catch (error) { result = {ok:false,latency_ms:null,reason:String(error?.message || "Proxy test failed").slice(0,240)}; }
      const checkedAt = now.toISOString();
      let update;
      if (result.ok) {
        update = {status:"alive",latency_ms:result.latency_ms,last_checked_at:checkedAt,last_success_at:checkedAt,first_failed_at:null,consecutive_failures:0,failure_reason:null,updated_at:checkedAt};
      } else {
        const firstFailed = row.first_failed_at || checkedAt;
        const failures = Number(row.consecutive_failures || 0)+1;
        const expired = now.getTime()-new Date(firstFailed).getTime() >= 72*60*60*1000;
        update = {status:expired?"removed":"unhealthy",latency_ms:null,last_checked_at:checkedAt,first_failed_at:firstFailed,consecutive_failures:failures,failure_reason:result.reason,updated_at:checkedAt};
      }
      const {error:updateError}=await db.from("socks5_proxy_pool").update(update).eq("id",row.id);
      if(updateError) throw updateError;
      return {id:row.id,ok:result.ok,status:update.status,latency_ms:update.latency_ms,reason:result.reason};
    }));
    results.push(...scanned);
  }
  return {scanned:results.length,results};
}
