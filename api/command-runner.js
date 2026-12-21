import { createClient } from "@supabase/supabase-js";
import { Sandbox } from "@vercel/sandbox";

const MAX_COMMAND_LENGTH = 2500;
const MAX_OUTPUT_LENGTH = 20000;
const COMMAND_TIMEOUT_MS = 120000;
const SANDBOX_TIMEOUT_MS = 150000;

function send(res, status, body) {
  return res.status(status).json(body);
}

export default async function handler(req, res) {
  if (req.method === "OPTIONS") {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
    return res.status(204).end();
  }
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST, OPTIONS");
    return send(res, 405, { error: "Method not allowed" });
  }

  const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || "");
  if (!match) return send(res, 401, { error: "Sign in required" });

  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const anonKey = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY;
  if (!url || !anonKey) return send(res, 503, { error: "Supabase configuration is missing in Vercel." });

  const authClient = createClient(url, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: "Bearer " + match[1] } },
  });
  const { data: auth, error: authError } = await authClient.auth.getUser(match[1]);
  if (authError || !auth.user) return send(res, 401, { error: "Session is invalid or expired" });
  if (auth.user.app_metadata?.role !== "admin") {
    return send(res, 403, { error: "ETUZA AI Admin access inahitajika." });
  }

  const command = typeof req.body?.command === "string" ? req.body.command.trim() : "";
  if (!command) return send(res, 400, { error: "Andika command kwanza." });
  if (command.length > MAX_COMMAND_LENGTH) {
    return send(res, 413, { error: "Command imezidi herufi 2,500." });
  }
  if (req.body?.confirmed !== true) {
    return send(res, 400, { error: "Thibitisha command kabla ya kuiendesha.", code: "CONFIRMATION_REQUIRED" });
  }

  // The command runs only inside a disposable microVM. Privileged host-management
  // commands are still denied; no host credentials or environment variables are passed in.
  const denied = /(^|[;&|\s])(sudo|su|shutdown|reboot|poweroff|mkfs(?:\.\w+)?|fdisk|parted|mount|umount|iptables|nft|useradd|userdel|passwd)(?=$|[;&|\s])/i;
  if (denied.test(command)) {
    return send(res, 400, { error: "Command hii imezuiwa kwa usalama. Privileged/system-management commands haziruhusiwi." });
  }
  if (/169\.254\.169\.254|metadata\.google\.internal/i.test(command)) {
    return send(res, 400, { error: "Metadata endpoints haziruhusiwi kutoka Command Runner." });
  }

  const allowNetwork = req.body?.allowNetwork === true;
  if (allowNetwork && req.body?.networkConfirmed !== true) {
    return send(res, 400, { error: "Thibitisha wazi matumizi ya internet kabla ya kuruhusu network.", code: "NETWORK_CONFIRMATION_REQUIRED" });
  }

  let sandbox;
  const startedAt = Date.now();
  try {
    sandbox = await Sandbox.create({
      image: "vercel/sandbox/universal:latest",
      timeout: SANDBOX_TIMEOUT_MS,
      resources: { vcpus: 1 },
      networkPolicy: allowNetwork ? "allow-all" : "deny-all",
      persistent: false,
    });
    const result = await sandbox.runCommand({
      cmd: "bash",
      args: ["-lc", command],
      timeoutMs: COMMAND_TIMEOUT_MS,
    });
    const stdout = (await result.stdout()).slice(0, MAX_OUTPUT_LENGTH);
    const stderr = (await result.stderr()).slice(0, MAX_OUTPUT_LENGTH);
    return send(res, 200, {
      success: true,
      exitCode: result.exitCode,
      stdout,
      stderr,
      durationMs: Date.now() - startedAt,
      sandbox: "ephemeral-linux-microvm",
      networkEnabled: allowNetwork,
      outputTruncated: stdout.length >= MAX_OUTPUT_LENGTH || stderr.length >= MAX_OUTPUT_LENGTH,
    });
  } catch (error) {
    const message = String(error?.message || "COMMAND_RUNNER_FAILED").slice(0, 180);
    console.error("[command-runner] execution_failed", { code: error?.code || "UNKNOWN" });
    return send(res, 502, {
      error: "Cloud Command Runner haikuweza kukamilisha command. Hakikisha Vercel Sandbox imewezeshwa kwenye project.",
      detail: message,
      code: "SANDBOX_EXECUTION_FAILED",
    });
  } finally {
    if (sandbox) {
      try { await sandbox.stop(); }
      catch { /* The sandbox may already have expired. */ }
    }
  }
}

export const config = { maxDuration: 240 };
