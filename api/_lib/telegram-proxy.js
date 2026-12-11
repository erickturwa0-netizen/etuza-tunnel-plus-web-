import { createDecipheriv, createHash } from "node:crypto";
import { MTProxyTransport } from "teleproto";

function decryptProxySecret(value) {
  const [version, iv, data, tag] = String(value || "").split(".");
  if (version !== "v1" || !iv || !data || !tag) throw new Error("Encrypted Telegram proxy secret is invalid");
  const key = Buffer.from(process.env.TELEGRAM_SECRET_ENCRYPTION_KEY || "", "base64");
  if (key.length !== 32) throw new Error("Telegram encryption is not configured");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]).toString("utf8");
}

export function telegramProxySettings(settings) {
  if (!settings?.proxy_enabled) return null;
  const host = String(settings.proxy_host || "").trim();
  const port = Number(settings.proxy_port);
  if (!host || !/^[a-z0-9.-]+$/i.test(host) || host.includes("..")) throw new Error("Telegram MTProxy host is invalid");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Telegram MTProxy port is invalid");
  const secret = decryptProxySecret(settings.proxy_secret_enc);
  if (secret.length < 16 || secret.length > 256 || /\s/.test(secret)) throw new Error("Telegram MTProxy secret is invalid");
  return { host, port, secret };
}

export function telegramProxyTransport(settings) {
  const proxy = telegramProxySettings(settings);
  return proxy ? new MTProxyTransport(proxy) : undefined;
}

export function telegramProxyFingerprint(settings) {
  const proxy = telegramProxySettings(settings);
  if (!proxy) return "direct";
  return createHash("sha256").update(proxy.host + "|" + proxy.port + "|" + proxy.secret).digest("hex");
}
