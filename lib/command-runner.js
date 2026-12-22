import { Sandbox } from "@vercel/sandbox";

const MAX_COMMAND_LENGTH = 2500;
const MAX_AGENT_CODE_LENGTH = 3000;
const MAX_OUTPUT_LENGTH = 20000;
const COMMAND_TIMEOUT_MS = 120000;

// Normal shell execution remains restricted to ETUZA admins and requires
// explicit confirmation. Chat agents get a separate, minimal Python path.
export async function runCommandRunner(user, body = {}) {
  const agentMode = body.agentMode === true;
  if (user?.app_metadata?.role !== "admin" && !agentMode) {
    return { status: 403, body: { error: "ETUZA AI Admin access inahitajika kwa shell commands." } };
  }

  const pythonCode = typeof body.pythonCode === "string" ? body.pythonCode.trim() : "";
  let command = "";

  if (agentMode) {
    if (!user?.id) return { status: 401, body: { error: "Authenticated user session inahitajika." } };
    if (!pythonCode) return { status: 400, body: { error: "Python sandbox code inahitajika." } };
    if (pythonCode.length > MAX_AGENT_CODE_LENGTH) {
      return { status: 413, body: { error: "Python sandbox code imezidi herufi 3,000." } };
    }
    const blockedPython = /\\b(import|from|open|exec|eval|compile|input|globals|locals|getattr|setattr|delattr|vars|breakpoint|help|__import__)\\b|__|\\b(os|sys|subprocess|socket|pathlib|shutil|requests|urllib|httpx)\\b/i;
    if (blockedPython.test(pythonCode)) {
      return { status: 400, body: { error: "Python sandbox imezuia imports, filesystem, reflection au network APIs." } };
    }
    command = "python3 -I -c [isolated code]";
  } else {
    command = typeof body.command === "string" ? body.command.trim() : "";
    if (!command) return { status: 400, body: { error: "Andika command kwanza." } };
    if (command.length > MAX_COMMAND_LENGTH) {
      return { status: 413, body: { error: "Command imezidi herufi 2,500." } };
    }
    if (body.confirmed !== true) {
      return { status: 400, body: { error: "Thibitisha command kabla ya kuiendesha.", code: "CONFIRMATION_REQUIRED" } };
    }

    const denied = /(^|[;&|\\s])(sudo|su|shutdown|reboot|poweroff|mkfs(?:\\.\\w+)?|fdisk|parted|mount|umount|iptables|nft|useradd|userdel|passwd)(?=$|[;&|\\s])/i;
    if (denied.test(command)) {
      return { status: 400, body: { error: "Command hii imezuiwa kwa usalama. Privileged/system-management commands haziruhusiwi." } };
    }
    if (/169\\.254\\.169\\.254|metadata\\.google\\.internal/i.test(command)) {
      return { status: 400, body: { error: "Metadata endpoints haziruhusiwi kutoka Command Runner." } };
    }
  }

  const allowNetwork = !agentMode && body.allowNetwork === true;
  if (allowNetwork && body.networkConfirmed !== true) {
    return { status: 400, body: { error: "Thibitisha wazi matumizi ya internet kabla ya kuruhusu network.", code: "NETWORK_CONFIRMATION_REQUIRED" } };
  }

  let sandbox;
  const startedAt = Date.now();
  const commandTimeout = agentMode ? 45000 : COMMAND_TIMEOUT_MS;
  try {
    sandbox = await Sandbox.create({
      timeout: commandTimeout,
      resources: { vcpus: 1 },
      networkPolicy: allowNetwork ? "allow-all" : "deny-all",
      persistent: false,
    });
    const result = agentMode
      ? await sandbox.runCommand("python3", ["-I", "-c", pythonCode])
      : await sandbox.runCommand("bash", ["-lc", command]);
    const stdout = (await result.stdout()).slice(0, agentMode ? 7000 : MAX_OUTPUT_LENGTH);
    const stderr = (await result.stderr()).slice(0, agentMode ? 7000 : MAX_OUTPUT_LENGTH);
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
        executionMode: agentMode ? "restricted-python" : "admin-shell",
        outputTruncated: stdout.length >= (agentMode ? 7000 : MAX_OUTPUT_LENGTH) ||
          stderr.length >= (agentMode ? 7000 : MAX_OUTPUT_LENGTH),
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
