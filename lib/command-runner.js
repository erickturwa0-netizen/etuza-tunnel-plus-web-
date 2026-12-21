import { Sandbox } from "@vercel/sandbox";
import { getVercelOidcToken } from "@vercel/oidc";

const MAX_COMMAND_LENGTH = 2500;
const MAX_OUTPUT_LENGTH = 20000;
const COMMAND_TIMEOUT_MS = 120000;
const SANDBOX_TIMEOUT_MS = 150000;

export async function runCommandRunner(user, body = {}) {
  if (user?.app_metadata?.role !== "admin") {
    return { status: 403, body: { error: "ETUZA AI Admin access inahitajika." } };
  }
  const command = typeof body.command === "string" ? body.command.trim() : "";
  if (!command) return { status: 400, body: { error: "Andika command kwanza." } };
  if (command.length > MAX_COMMAND_LENGTH) {
    return { status: 413, body: { error: "Command imezidi herufi 2,500." } };
  }
  if (body.confirmed !== true) {
    return { status: 400, body: { error: "Thibitisha command kabla ya kuiendesha.", code: "CONFIRMATION_REQUIRED" } };
  }

  const denied = /(^|[;&|\s])(sudo|su|shutdown|reboot|poweroff|mkfs(?:\.\w+)?|fdisk|parted|mount|umount|iptables|nft|useradd|userdel|passwd)(?=$|[;&|\s])/i;
  if (denied.test(command)) {
    return { status: 400, body: { error: "Command hii imezuiwa kwa usalama. Privileged/system-management commands haziruhusiwi." } };
  }
  if (/169\.254\.169\.254|metadata\.google\.internal/i.test(command)) {
    return { status: 400, body: { error: "Metadata endpoints haziruhusiwi kutoka Command Runner." } };
  }

  const allowNetwork = body.allowNetwork === true;
  if (allowNetwork && body.networkConfirmed !== true) {
    return { status: 400, body: { error: "Thibitisha wazi matumizi ya internet kabla ya kuruhusu network.", code: "NETWORK_CONFIRMATION_REQUIRED" } };
  }

  let sandbox;
  const startedAt = Date.now();
  try {
    const oidcToken = await getVercelOidcToken();
    const teamId = process.env.VERCEL_ORG_ID || "team_7lLJI2KhB3qlAZJeLMnzB31O";
    const projectId = process.env.VERCEL_PROJECT_ID || "prj_pAZOjh0pOgoTuzTcnIQSviGgedXL";
    sandbox = await Sandbox.create({
      token: oidcToken,
      teamId,
      projectId,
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
    return {
      status: 200,
      body: {
        success: true,
        exitCode: result.exitCode,
        stdout,
        stderr,
        durationMs: Date.now() - startedAt,
        sandbox: "ephemeral-linux-microvm",
        networkEnabled: allowNetwork,
        outputTruncated: stdout.length >= MAX_OUTPUT_LENGTH || stderr.length >= MAX_OUTPUT_LENGTH,
      },
    };
  } catch (error) {
    const message = String(error?.message || "COMMAND_RUNNER_FAILED").slice(0, 180);
    console.error("[command-runner] execution_failed", { code: error?.code || "UNKNOWN" });
    return {
      status: 502,
      body: {
        error: "Cloud Command Runner haikuweza kukamilisha command. Hakikisha Vercel Sandbox imewezeshwa kwenye project.",
        detail: message,
        code: "SANDBOX_EXECUTION_FAILED",
      },
    };
  } finally {
    if (sandbox) {
      try { await sandbox.stop(); }
      catch { /* The sandbox may already have expired. */ }
    }
  }
}
