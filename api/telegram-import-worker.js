import { createClient } from "@supabase/supabase-js";

function reply(res, status, body) {
  res.setHeader("Cache-Control", "no-store, private");
  return res.status(status).json(body);
}

export const config = { maxDuration: 60 };

export default async function handler(req, res) {
  if (req.method !== "GET" && req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return reply(res, 405, { error: "Method not allowed" });
  }
  const secret = process.env.HUB_IMPORT_WORKER_SECRET || process.env.CRON_SECRET;
  const auth = /^Bearer\\s+(.+)$/i.exec(req.headers.authorization || "");
  if (!secret || !auth || auth[1] !== secret) return reply(res, 401, { error: "Unauthorized" });

  const url = process.env.VITE_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceKey) return reply(res, 503, { error: "Supabase worker configuration is missing" });
  const db = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });

  let claimed = 0;
  let processed = 0;
  const outcomes = [];
  try {
    for (let jobIndex = 0; jobIndex < 1; jobIndex++) {
      const { data: jobs, error: claimError } = await db.rpc("claim_hub_import_job");
      if (claimError) throw claimError;
      const job = Array.isArray(jobs) ? jobs[0] : null;
      if (!job) break;
      claimed++;

      if (job.category !== "movie") {
        await db.from("hub_import_jobs").update({
          status: "failed",
          last_error: "Worker ya sasa inasaidia Movie pekee; TV/Anime/Games bado hazijaunganishwa.",
          lease_expires_at: null,
          updated_at: new Date().toISOString(),
        }).eq("id", job.id);
        outcomes.push({ id: job.id, status: "failed", reason: "unsupported_category" });
        continue;
      }

      let cursor = Number(job.cursor_message_id) || 0;
      let scanned = 0, recognized = 0, imported = 0, duplicates = 0, failed = 0, aiProcessed = 0;
      let finished = false;
      let lastError = null;
      try {
        for (let batch = 0; batch < 3; batch++) {
          const host = String(req.headers["x-forwarded-host"] || req.headers.host || "");
          if (!host) throw new Error("Missing worker host");
          const response = await fetch("https://" + host + "/api/telegram-channel-import", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: "Bearer " + secret,
              "x-hub-job-user-id": job.created_by,
            },
            body: JSON.stringify({ channelUrl: job.channel_url, category: job.category, limit: 5, offsetId: cursor }),
            signal: AbortSignal.timeout(25000),
          });
          const payload = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(String(payload.error || "Telegram batch failed").slice(0, 300));
          scanned += Number(payload.scanned) || 0;
          recognized += Number(payload.videosFound) || 0;
          imported += Number(payload.imported) || 0;
          duplicates += Number(payload.duplicates) || 0;
          failed += Number(payload.failed) || 0;
          aiProcessed += Number(payload.aiProcessed) || 0;
          const next = Number(payload.nextOffsetId) || 0;
          finished = !payload.hasMore || !next || next === cursor;
          if (next) cursor = next;
          processed++;
          if (finished) break;
        }
      } catch (error) {
        lastError = String(error?.message || "Worker batch failed").slice(0, 500);
      }

      const update = {
        cursor_message_id: cursor,
        scanned_count: Number(job.scanned_count || 0) + scanned,
        recognized_count: Number(job.recognized_count || 0) + recognized,
        imported_count: Number(job.imported_count || 0) + imported,
        duplicate_count: Number(job.duplicate_count || 0) + duplicates,
        failed_count: Number(job.failed_count || 0) + failed,
        ai_processed_count: Number(job.ai_processed_count || 0) + aiProcessed,
        status: lastError ? "queued" : finished ? "completed" : "queued",
        last_error: lastError,
        retry_after: lastError ? new Date(Date.now() + 60000).toISOString() : null,
        lease_expires_at: null,
        heartbeat_at: new Date().toISOString(),
        completed_at: !lastError && finished ? new Date().toISOString() : null,
        updated_at: new Date().toISOString(),
      };
      const { error: updateError } = await db.from("hub_import_jobs").update(update).eq("id", job.id);
      if (updateError) throw updateError;
      outcomes.push({ id: job.id, status: update.status, scanned, imported, duplicates, failed, finished, error: lastError });
    }
    return reply(res, 200, { ok: true, claimed, batchesProcessed: processed, outcomes });
  } catch (error) {
    return reply(res, 500, { error: String(error?.message || "Worker failed").slice(0, 500) });
  }
}
