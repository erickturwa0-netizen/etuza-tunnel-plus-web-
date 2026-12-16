import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
};
function reply(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), { status, headers: corsHeaders });
}
function remainingText(expiresAt: string): string {
  const ms = Math.max(0, new Date(expiresAt).getTime() - Date.now());
  const days = Math.floor(ms / 86400000);
  const hours = Math.floor((ms % 86400000) / 3600000);
  const minutes = Math.max(1, Math.floor((ms % 3600000) / 60000));
  if (days > 0) return days + " siku " + hours + " saa";
  if (hours > 0) return hours + " saa " + minutes + " dakika";
  return minutes + " dakika";
}
async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

async function signedTelegramMediaUrl(contentId: string, deviceId: string): Promise<string> {
  const secret = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!secret) throw new Error("Hub signing is not configured");
  // Keep the device-signed URL valid for long mobile streams and resumable downloads.
  const expires = Math.floor(Date.now() / 1000) + 24 * 60 * 60;
  const payload = contentId + "|" + deviceId + "|" + expires;
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload)));
  const sig = btoa(String.fromCharCode(...signature)).split("+").join("-").split("/").join("_").replace(/=+$/g, "");
  return "https://etuza-tunnel-plus-web.vercel.app/api/hub-stream?id=" +
    encodeURIComponent(contentId) + "&device=" + encodeURIComponent(deviceId) +
    "&exp=" + expires + "&sig=" + encodeURIComponent(sig);
}
function newDeviceToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceKey) return reply(503, { error: "Hub service is not configured" });
  const admin = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const path = new URL(req.url).pathname.replace(/\/+$/, "");

  if (req.method === "GET" && path.endsWith("/catalog")) {
    // PostgREST has a per-response max-row limit (commonly 1,000).
    // Fetch stable 500-row pages so older catalog entries are not silently omitted.
    const pageSize = 500;
    const rows: Array<{
      id: string;
      title: string;
      description: string | null;
      content_type: string;
      content_category: string | null;
      sub_category: string | null;
      is_trending: boolean | null;
      hero_banner_text: string | null;
      hero_banner_order: number | null;
      tmdb_id: number | null;
      tmdb_media_type: string | null;
      cover_url: string | null;
      mime_type: string | null;
      file_name: string | null;
      telegram_source_url: string | null;
      created_at: string;
    }> = [];
    let offset = 0;
    let totalCount = 0;
    let pageCount = 0;

    while (true) {
      const { data, error, count } = await admin.from("hub_content")
        .select("id,title,description,content_type,content_category,sub_category,is_trending,hero_banner_text,hero_banner_order,tmdb_id,tmdb_media_type,cover_url,mime_type,file_name,telegram_source_url,created_at", { count: offset === 0 ? "exact" : undefined })
        .eq("is_published", true)
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .range(offset, offset + pageSize - 1);

      if (error) {
        console.error("[hub-catalog] page_fetch_failed", { offset, message: error.message });
        return reply(503, { error: "Catalog is temporarily unavailable" });
      }

      const page = data || [];
      if (offset === 0) totalCount = count ?? page.length;
      rows.push(...page);
      pageCount += 1;

      if (page.length < pageSize) break;
      offset += page.length;
    }

    console.info("[hub-catalog] catalog_loaded", {
      totalCount,
      rowsReturned: rows.length,
      pageCount,
      pageSize,
    });

    return reply(200, {
      totalCount: totalCount || rows.length,
      pageCount,
      items: rows.map(item => ({
        id: item.id, title: item.title, description: item.description,
        type: item.content_type, category: item.content_category || item.content_type, subCategory: item.sub_category || null, isTrending: Boolean(item.is_trending), heroBannerText: item.hero_banner_text || "", heroBannerOrder: item.hero_banner_order ?? null, tmdbId: item.tmdb_id ?? null, tmdbMediaType: item.tmdb_media_type || null, coverUrl: item.cover_url, mimeType: item.mime_type, fileName: item.file_name, telegramPostUrl: item.telegram_source_url,
      })),
    });
  }

  if (req.method === "POST" && path.endsWith("/verify")) {
    let body: Record<string, unknown>;
    try { body = await req.json(); } catch { return reply(400, { valid: false, message: "Invalid request" }); }
    const code = String(body.code || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    const deviceToken = String(body.deviceToken || "").trim();
    const contentId = String(body.contentId || "").trim();
    const deviceId = String(body.deviceId || "").trim();
    const deviceLabel = String(body.deviceLabel || "Android device").trim().replace(/[\r\n\t]/g, " ").slice(0, 80) || "Android device";
    const requestedAction = String(body.action || "").trim().toLowerCase();
    if (!/^[0-9a-f-]{36}$/i.test(contentId) || deviceId.length < 8 || deviceId.length > 128) {
      return reply(400, { valid: false, message: "Content or device details are invalid" });
    }

    const { data: content, error: contentError } = await admin.from("hub_content")
      .select("id,title,content_type,media_url,download_url,media_path,file_name,mime_type,telegram_source_url")
      .eq("id", contentId).eq("is_published", true).maybeSingle();
    if (contentError || !content) return reply(404, { valid: false, message: "Maudhui haya hayapatikani." });

    const { data: appSettings, error: appSettingsError } = await admin.from("hub_app_settings")
      .select("require_access_code").eq("id", "global").maybeSingle();
    if (appSettingsError || !appSettings) {
      return reply(503, { valid: false, message: "Mipangilio ya access haipatikani kwa sasa." });
    }
    const requireAccessCode = appSettings.require_access_code !== false;

    let expiresAt = "";
    let returnedToken = deviceToken;
    if (!requireAccessCode) {
      expiresAt = new Date(Date.now() + 365 * 86400 * 1000).toISOString();
      returnedToken = deviceToken.length >= 32 && deviceToken.length <= 128 ? deviceToken : newDeviceToken();
    } else if (deviceToken.length >= 32 && deviceToken.length <= 128) {
      const tokenHash = await sha256(deviceToken);
      const { data: access, error } = await admin.from("hub_device_access")
        .select("id,access_code_id,expires_at,revoked_at")
        .eq("access_token_hash", tokenHash).eq("device_id", deviceId).maybeSingle();
      if (error || !access || access.revoked_at || new Date(access.expires_at).getTime() <= Date.now()) {
        return reply(403, { valid: false, needsCode: true, message: "Muda wa access umeisha. Weka code mpya." });
      }
      const { data: codeRow, error: codeError } = await admin.from("hub_access_codes")
        .select("id,revoked_at").eq("id", access.access_code_id).maybeSingle();
      if (codeError || !codeRow || codeRow.revoked_at) {
        return reply(403, { valid: false, needsCode: true, message: "Access code imefutwa. Weka code mpya." });
      }
      expiresAt = access.expires_at;
      const { error: touchError } = await admin.from("hub_device_access")
        .update({ last_seen_at: new Date().toISOString(), device_label: deviceLabel }).eq("id", access.id);
      if (touchError) return reply(503, { valid: false, message: "Imeshindikana kusasisha taarifa za kifaa." });
    } else {
      if (code.length < 8 || code.length > 80) {
        return reply(403, { valid: false, needsCode: true, message: code.length === 0 ? "Weka access code ili kuendelea." : "Access code haijakamilika. Angalia code yako." });
      }
      const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();
      const { count: attempts } = await admin.from("hub_access_attempts")
        .select("id", { count: "exact", head: true }).eq("device_id", deviceId).gte("attempted_at", tenMinutesAgo);
      if ((attempts || 0) >= 10) return reply(429, { valid: false, message: "Majaribio mengi. Subiri dakika chache." });

      const codeHash = await sha256(code);
      const { data: accessCode, error: codeError } = await admin.from("hub_access_codes")
        .select("id,duration_seconds,device_limit,redeem_by,revoked_at")
        .eq("code_hash", codeHash).maybeSingle();
      if (codeError || !accessCode || accessCode.revoked_at || new Date(accessCode.redeem_by).getTime() <= Date.now()) {
        await admin.from("hub_access_attempts").insert({ device_id: deviceId });
        return reply(403, { valid: false, needsCode: true, message: "Code si sahihi, imeisha muda au imefutwa." });
      }

      const { data: existing, error: existingError } = await admin.from("hub_device_access")
        .select("id,expires_at,revoked_at")
        .eq("access_code_id", accessCode.id).eq("device_id", deviceId).maybeSingle();
      if (existingError) return reply(503, { valid: false, message: "Imeshindikana kuhakiki ruhusa." });
      if (existing?.revoked_at) return reply(403, { valid: false, needsCode: true, message: "Ruhusa ya kifaa hiki imefutwa." });
      if (existing && new Date(existing.expires_at).getTime() <= Date.now()) {
        return reply(403, { valid: false, needsCode: true, message: "Muda wa access code kwenye kifaa hiki umeisha." });
      }

      const now = new Date();
      expiresAt = existing ? existing.expires_at : new Date(now.getTime() + accessCode.duration_seconds * 1000).toISOString();
      returnedToken = newDeviceToken();
      const tokenHash = await sha256(returnedToken);
      if (existing) {
        const { error } = await admin.from("hub_device_access").update({
          access_token_hash: tokenHash, last_seen_at: now.toISOString(), device_label: deviceLabel,
        }).eq("id", existing.id);
        if (error) return reply(503, { valid: false, message: "Imeshindikana kusasisha ruhusa." });
      } else {
        const { count, error: countError } = await admin.from("hub_device_access")
          .select("id", { count: "exact", head: true }).eq("access_code_id", accessCode.id);
        if (countError) return reply(503, { valid: false, message: "Imeshindikana kuangalia idadi ya vifaa." });
        if ((count || 0) >= accessCode.device_limit) {
          return reply(403, { valid: false, needsCode: true, message: "Code hii imetumika kwenye idadi ya juu ya vifaa." });
        }
        const { error } = await admin.from("hub_device_access").insert({
          access_code_id: accessCode.id, device_id: deviceId, device_label: deviceLabel,
          access_token_hash: tokenHash, activated_at: now.toISOString(), last_seen_at: now.toISOString(), expires_at: expiresAt,
        });
        if (error) return reply(503, { valid: false, message: "Imeshindikana kuanzisha ruhusa ya kifaa." });
      }
    }


    const mediaAction = content.content_type === "file"
      ? "download"
      : content.content_type === "movie"
        ? (requestedAction === "download" ? "download" : "stream")
        : null;
    if (mediaAction) {
      const eventNow = new Date();
      const eventTime = eventNow.toISOString();
      const { error: eventError } = await admin.from("hub_media_events").upsert({
        content_id: content.id,
        content_title: content.title,
        device_id: deviceId,
        device_label: deviceLabel,
        action: mediaAction,
        event_day: eventTime.slice(0, 10),
        occurred_at: eventTime,
        last_seen_at: eventTime,
      }, { onConflict: "content_id,device_id,action,event_day" });
      if (eventError) console.error("[hub-media-analytics] event_write_failed", eventError.message);
    }

    let signedUrl: string | null = null;
    if (content.media_path) {
      const { data: signed, error } = await admin.storage.from("hub-media").createSignedUrl(
        content.media_path, 3600, { download: content.content_type === "file" ? (content.file_name || true) : false }
      );
      if (error || !signed?.signedUrl) return reply(503, { valid: false, message: "Faili halipatikani kwa sasa." });
      signedUrl = signed.signedUrl;
    }

    let telegramMediaUrl: string | null = null;
    if (content.telegram_source_url && ["movie", "file", "image"].includes(content.content_type)) {
      try {
        telegramMediaUrl = await signedTelegramMediaUrl(contentId, deviceId);
      } catch {
        return reply(503, { valid: false, message: "Telegram media streaming haijasanidiwa." });
      }
    }

    return reply(200, {
      valid: true, deviceToken: returnedToken, remainingText: requireAccessCode ? remainingText(expiresAt) : "", expiresAt,
      streamUrl: content.content_type === "movie"
        ? (telegramMediaUrl || content.media_url || signedUrl)
        : null,
      imageUrl: content.content_type === "image"
        ? (telegramMediaUrl || (!content.telegram_source_url ? signedUrl : null))
        : null,
      telegramPostUrl: content.telegram_source_url && !["movie", "file", "image"].includes(content.content_type)
        ? content.telegram_source_url : null,
      mimeType: content.mime_type || null,
      fileName: content.file_name || null,
      downloadUrl: content.content_type === "file"
        ? (telegramMediaUrl || content.download_url || content.media_url || signedUrl)
        : (content.telegram_source_url ? null : (content.download_url || signedUrl)),
    });
  }
  return reply(404, { error: "Route not found" });
});
