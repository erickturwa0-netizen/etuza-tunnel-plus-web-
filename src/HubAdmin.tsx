import { useCallback, useEffect, useMemo, useState } from "react";
import type { FormEvent } from "react";
import { supabase } from "./lib/supabase";
import "./hub.css";
import TelegramChannelImport from "./TelegramChannelImport";

type HubContent = {
  id: string;
  title: string;
  description: string;
  content_type: "movie" | "file" | "image";
  content_category?: "movie" | "tv_series" | "anime" | "game" | "file" | "image";
  sub_category?: string | null;
  is_trending?: boolean;
  hero_banner_text?: string | null;
  cover_url: string | null;
  media_url: string | null;
  download_url: string | null;
  media_path: string | null;
  file_name: string | null;
  telegram_source_url: string | null;
  is_published: boolean;
  created_at: string;
};

type HubCode = {
  id: string;
  duration_seconds: number;
  device_limit: number;
  redeem_by: string;
  revoked_at: string | null;
  created_at: string;
};

type TelegramPanelState = {
  configured: boolean;
  status: "not_configured" | "credentials_saved" | "code_sent" | "password_required" | "connected";
  phoneMask: string | null;
  telegramUsername: string | null;
  displayName: string | null;
  codeDelivery: string | null;
  proxyEnabled: boolean;
  proxyConfigured: boolean;
  proxyHost: string | null;
  proxyPort: number | null;
};

type HubMediaEvent = {
  id: string;
  content_id: string | null;
  content_title: string;
  device_id: string;
  device_label: string;
  action: "stream" | "download";
  occurred_at: string;
  last_seen_at: string;
};

type HubDevice = {
  id: string;
  access_code_id: string;
  device_id: string;
  device_label: string | null;
  activated_at: string;
  expires_at: string;
  last_seen_at: string;
  revoked_at: string | null;
};

function dateText(value?: string | null) {
  if (!value) return "—";
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString();
}
function durationText(seconds: number) {
  if (seconds % 86400 === 0) return (seconds / 86400) + " siku";
  if (seconds % 3600 === 0) return (seconds / 3600) + " saa";
  return Math.round(seconds / 60) + " dakika";
}
async function hashCode(code: string) {
  const bytes = new TextEncoder().encode(code.toUpperCase().replace(/[^A-Z0-9]/g, ""));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

export default function HubAdmin({ userId }: { userId: string }) {
  const [items, setItems] = useState<HubContent[]>([]);
  const [codes, setCodes] = useState<HubCode[]>([]);
  const [devices, setDevices] = useState<HubDevice[]>([]);
  const [mediaEvents, setMediaEvents] = useState<HubMediaEvent[]>([]);
  const [mediaEventTotals, setMediaEventTotals] = useState({ streams: 0, downloads: 0 });
  const [analyticsError, setAnalyticsError] = useState("");
  const [requireAccessCode, setRequireAccessCode] = useState(true);
  const [accessCodeSettingBusy, setAccessCodeSettingBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [duration, setDuration] = useState("604800");
  const [customDays, setCustomDays] = useState("7");
  const [deviceLimit, setDeviceLimit] = useState("1");
  const [newCode, setNewCode] = useState("");
  const [telegramState, setTelegramState] = useState<TelegramPanelState>({
    configured: false, status: "not_configured", phoneMask: null,
    telegramUsername: null, displayName: null, codeDelivery: null,
    proxyEnabled: false, proxyConfigured: false, proxyHost: null, proxyPort: null,
  });
  const [telegramApiId, setTelegramApiId] = useState("");
  const [telegramApiHash, setTelegramApiHash] = useState("");
  const [telegramPhone, setTelegramPhone] = useState("");
  const [telegramCode, setTelegramCode] = useState("");
  const [telegramPassword, setTelegramPassword] = useState("");
  const [telegramPostUrl, setTelegramPostUrl] = useState("");
  const [telegramPostCoverLink, setTelegramPostCoverLink] = useState("");
  const [telegramPostTitle, setTelegramPostTitle] = useState("");
  const [telegramPostCategory, setTelegramPostCategory] = useState<"movie" | "tv_series" | "anime">("movie");
  const [telegramAutoCover, setTelegramAutoCover] = useState<{title:string;posterUrl:string;source:string} | null>(null);
  const [telegramCoverSearchBusy, setTelegramCoverSearchBusy] = useState(false);
  const [telegramCoverSearchError, setTelegramCoverSearchError] = useState("");
  const [coverRepairBusy, setCoverRepairBusy] = useState(false);
  const [coverRepairProgress, setCoverRepairProgress] = useState("");
  const [telegramImportBusy, setTelegramImportBusy] = useState(false);
  const [telegramBusy, setTelegramBusy] = useState(false);
  const [telegramError, setTelegramError] = useState("");
  const [telegramNotice, setTelegramNotice] = useState("");
  const [telegramProxyEnabled, setTelegramProxyEnabled] = useState(false);
  const [telegramProxyHost, setTelegramProxyHost] = useState("194.120.230.120");
  const [telegramProxyPort, setTelegramProxyPort] = useState("443");
  const [telegramProxySecret, setTelegramProxySecret] = useState("");
  const [telegramProxyBusy, setTelegramProxyBusy] = useState(false);

  const refresh = useCallback(async () => {
    if (!supabase) return;
    setLoading(true);
    const contentPromise = (async () => {
      const allRows: HubContent[] = [];
      let offset = 0;
      const pageSize = 500;
      while (true) {
        const page = await supabase.from("hub_content")
          .select("id,title,description,content_type,content_category,sub_category,is_trending,hero_banner_text,cover_url,media_url,download_url,media_path,file_name,telegram_source_url,is_published,created_at")
          .order("created_at", { ascending: false })
          .order("id", { ascending: false })
          .range(offset, offset + pageSize - 1);
        if (page.error) return { data: null, error: page.error };
        const rows = page.data || [];
        allRows.push(...rows as HubContent[]);
        if (rows.length < pageSize) break;
        offset += rows.length;
      }
      return { data: allRows, error: null };
    })();
    const [contentResult, codeResult, deviceResult, settingsResult] = await Promise.all([
      contentPromise,
      supabase.from("hub_access_codes").select("id,duration_seconds,device_limit,redeem_by,revoked_at,created_at").order("created_at", { ascending: false }).limit(100),
      supabase.from("hub_device_access").select("id,access_code_id,device_id,device_label,activated_at,expires_at,last_seen_at,revoked_at").order("last_seen_at", { ascending: false }).limit(200),
      supabase.from("hub_app_settings").select("require_access_code").eq("id", "global").single(),
    ]);
    const firstError = contentResult.error || codeResult.error || deviceResult.error || settingsResult.error;
    if (firstError) setError("Imeshindikana kupakia data za HUB: " + firstError.message);
    else setError("");
    setItems((contentResult.data || []) as HubContent[]);
    setCodes((codeResult.data || []) as HubCode[]);
    setDevices((deviceResult.data || []) as HubDevice[]);
    if (settingsResult.data) setRequireAccessCode(Boolean(settingsResult.data.require_access_code));
    try {
      const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
      if (sessionError || !sessionData.session) throw new Error("Ingia tena kwenye Admin Panel.");
      const response = await fetch("/api/telegram-auth?view=analytics", {
        headers: { Authorization: "Bearer " + sessionData.session.access_token },
        signal: AbortSignal.timeout(10000),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || "Analytics haipatikani.");
      setMediaEvents(Array.isArray(result.events) ? result.events : []);
      setMediaEventTotals({
        streams: Number(result.totals?.streams || 0),
        downloads: Number(result.totals?.downloads || 0),
      });
      setAnalyticsError("");
    } catch (analyticsFailure) {
      setAnalyticsError(analyticsFailure instanceof Error ? analyticsFailure.message : "Imeshindikana kupakia analytics.");
    }
    setLoading(false);
  }, []);


  async function telegramRequest(payload?: Record<string, unknown>, endpoint = "/api/telegram-auth") {
    if (!supabase) throw new Error("Supabase haijasanidiwa.");
    const { data, error: sessionError } = await supabase.auth.getSession();
    if (sessionError || !data.session) throw new Error("Ingia tena kwenye Admin Panel.");
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 30000);
    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: payload ? "POST" : "GET",
        headers: {
          Authorization: "Bearer " + data.session.access_token,
          ...(payload ? { "Content-Type": "application/json" } : {}),
        },
        body: payload ? JSON.stringify(payload) : undefined,
        signal: controller.signal,
      });
    } catch (fetchError) {
      if (controller.signal.aborted) {
        throw new Error("Telegram imechelewa kujibu. Hakikisha internet/MTProxy iko sawa, kisha jaribu tena.");
      }
      throw fetchError;
    } finally {
      window.clearTimeout(timeout);
    }
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || "Telegram service haipatikani.");
    return result;
  }

  async function loadTelegramStatus() {
    try {
      const status = await telegramRequest();
      setTelegramState({
        configured: Boolean(status.configured),
        status: status.status || "not_configured",
        phoneMask: status.phoneMask || null,
        telegramUsername: status.telegramUsername || null,
        displayName: status.displayName || null,
        codeDelivery: status.codeDelivery || null,
        proxyEnabled: Boolean(status.proxyEnabled),
        proxyConfigured: Boolean(status.proxyConfigured),
        proxyHost: status.proxyHost || null,
        proxyPort: status.proxyPort ? Number(status.proxyPort) : null,
      });
      setTelegramProxyEnabled(Boolean(status.proxyEnabled));
      if (status.proxyHost) setTelegramProxyHost(status.proxyHost);
      if (status.proxyPort) setTelegramProxyPort(String(status.proxyPort));
      setTelegramError("");
    } catch (e) {
      setTelegramError(e instanceof Error ? e.message : "Imeshindikana kusoma Telegram status.");
    }
  }

  async function saveTelegramProxy(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const port = Number(telegramProxyPort);
    if (telegramProxyEnabled && (!telegramProxyHost.trim() || !Number.isInteger(port) || port < 1 || port > 65535)) {
      setTelegramError("Weka MTProxy host na port sahihi.");
      return;
    }
    setTelegramProxyBusy(true); setTelegramError(""); setTelegramNotice("");
    try {
      await telegramRequest({
        action: "saveProxy",
        enabled: telegramProxyEnabled,
        host: telegramProxyHost.trim(),
        port: telegramProxyPort.trim(),
        secret: telegramProxySecret,
      });
      setTelegramProxySecret("");
      setTelegramNotice(telegramProxyEnabled
        ? "Mipangilio ya MTProxy imehifadhiwa na kuwashwa kwenye server."
        : "MTProxy imezimwa. Telegram sasa itatumia muunganisho wa moja kwa moja wa server.");
      await loadTelegramStatus();
    } catch (e) {
      setTelegramError(e instanceof Error ? e.message : "Imeshindikana kuhifadhi MTProxy.");
    } finally { setTelegramProxyBusy(false); }
  }

  async function testTelegramProxy() {
    setTelegramProxyBusy(true); setTelegramError(""); setTelegramNotice("");
    try {
      const result = await telegramRequest({ action: "testProxy" });
      setTelegramNotice(result.message || "MTProxy imepimwa.");
    } catch (e) {
      setTelegramError(e instanceof Error ? e.message : "MTProxy haijaunganishwa.");
    } finally { setTelegramProxyBusy(false); }
  }

  async function saveTelegramCredentials(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setTelegramBusy(true); setTelegramError(""); setTelegramNotice("");
    try {
      await telegramRequest({ action: "saveCredentials", apiId: telegramApiId.trim(), apiHash: telegramApiHash.trim() });
      setTelegramApiHash("");
      setTelegramState(current => ({ ...current, configured: true, status: "credentials_saved", phoneMask: null, telegramUsername: null, displayName: null }));
      setTelegramNotice("API ID na API HASH zimehifadhiwa kwa usalama. Sasa weka namba ya simu uunganishe Telegram.");
    } catch (e) {
      setTelegramError(e instanceof Error ? e.message : "Imeshindikana kuhifadhi Telegram API.");
    } finally { setTelegramBusy(false); }
  }

  async function sendTelegramCode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setTelegramBusy(true); setTelegramError(""); setTelegramNotice("");
    try {
      const result = await telegramRequest({ action: "sendCode", phone: telegramPhone.trim() });
      setTelegramState(current => ({ ...current, configured: true, status: "code_sent", phoneMask: result.phoneMask || null, codeDelivery: result.codeDelivery || null }));
      setTelegramCode("");
      setTelegramNotice(result.codeDelivery === "telegram_app"
        ? "Telegram imetuma code ndani ya app yako ya Telegram. Fungua Telegram uichukue."
        : "Ombi la code limetumwa na Telegram. Angalia Telegram/SMS kulingana na njia ya akaunti yako.");
    } catch (e) {
      setTelegramError(e instanceof Error ? e.message : "Imeshindikana kutuma code ya Telegram.");
    } finally { setTelegramBusy(false); }
  }

  async function verifyTelegramCode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setTelegramBusy(true); setTelegramError(""); setTelegramNotice("");
    try {
      const result = await telegramRequest({ action: "verifyCode", code: telegramCode.trim() });
      setTelegramCode("");
      if (result.status === "password_required" || result.needsPassword) {
        setTelegramState(current => ({ ...current, status: "password_required" }));
        setTelegramNotice("Code imekubaliwa. Akaunti yako ina Two-Step Verification; weka password yake hapa.");
      } else {
        setTelegramState(current => ({ ...current, status: "connected", telegramUsername: result.telegramUsername || null, displayName: result.displayName || null }));
        setTelegramNotice("Telegram imeunganishwa. Session imehifadhiwa kwa usalama upande wa server.");
      }
      await loadTelegramStatus();
    } catch (e) {
      setTelegramError(e instanceof Error ? e.message : "Code haijathibitishwa.");
    } finally { setTelegramBusy(false); }
  }

  async function verifyTelegramPassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setTelegramBusy(true); setTelegramError(""); setTelegramNotice("");
    try {
      const result = await telegramRequest({ action: "verifyPassword", password: telegramPassword });
      setTelegramPassword("");
      setTelegramState(current => ({ ...current, status: "connected", telegramUsername: result.telegramUsername || null, displayName: result.displayName || null }));
      setTelegramNotice("Telegram imeunganishwa. Session imehifadhiwa kwa usalama upande wa server.");
      await loadTelegramStatus();
    } catch (e) {
      setTelegramError(e instanceof Error ? e.message : "Two-Step Verification password haijakubaliwa.");
    } finally { setTelegramBusy(false); }
  }

  async function disconnectTelegram() {
    if (!window.confirm("Ondoa Telegram session ya ETUZA HUB? Akaunti itahitaji kuunganishwa tena.")) return;
    setTelegramBusy(true); setTelegramError(""); setTelegramNotice("");
    try {
      await telegramRequest({ action: "disconnect" });
      setTelegramState(current => ({ ...current, status: "credentials_saved", phoneMask: null, telegramUsername: null, displayName: null, codeDelivery: null }));
      setTelegramPassword(""); setTelegramCode("");
      setTelegramNotice("Telegram session imeondolewa. API ID na API HASH bado zimehifadhiwa.");
      await loadTelegramStatus();
    } catch (e) {
      setTelegramError(e instanceof Error ? e.message : "Imeshindikana kutoa Telegram session.");
    } finally { setTelegramBusy(false); }
  }

  async function importTelegramPost(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!supabase) return;
    setTelegramImportBusy(true); setError(""); setNotice("");
    try {
      const coverUrl: string | null = telegramAutoCover?.posterUrl || null;
      const result = await telegramRequest({
        link: telegramPostUrl.trim(),
        title: telegramPostTitle.trim(),
        category: telegramPostCategory,
        coverUrl,
        coverPostLink: telegramPostCoverLink.trim(),
      }, "/api/telegram-import");
      setTelegramPostUrl(""); setTelegramPostTitle(""); setTelegramPostCoverLink(""); setTelegramPostCategory("movie");
      const typeLabel = result.type === "movie" ? "video" : result.type === "image" ? "picha" : "file";
      setNotice("Telegram imehifadhiwa: " + result.title + " (" + typeLabel + "). " + (result.coverSource ? "Cover: " + result.coverSource + "." : "Cover haikupatikana; unaweza kupakia mwenyewe.") + " Media yenyewe imebaki Telegram.");
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Imeshindikana kuhifadhi Telegram link.");
    } finally {
      setTelegramImportBusy(false);
    }
  }

  useEffect(() => {
    void refresh();
    void loadTelegramStatus();
  }, [refresh]);

  // Search poster APIs automatically while the admin types the Telegram content title.
  useEffect(() => {
    const query = telegramPostTitle.trim();
    if (query.length < 2) {
      setTelegramAutoCover(null);
      setTelegramCoverSearchError("");
      setTelegramCoverSearchBusy(false);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      if (!supabase) return;
      setTelegramCoverSearchBusy(true);
      setTelegramAutoCover(null);
      setTelegramCoverSearchError("");
      try {
        const { data, error: sessionError } = await supabase.auth.getSession();
        if (sessionError || !data.session) throw new Error("Ingia tena kwenye Admin Panel.");
        const response = await fetch("/api/covers?title=" + encodeURIComponent(query) + "&category=" + encodeURIComponent(telegramPostCategory), {
          headers: { Authorization: "Bearer " + data.session.access_token },
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(result.error || "Cover search haikufanikiwa.");
        const first = Array.isArray(result.results) ? result.results[0] : null;
        if (!cancelled && first?.posterUrl) {
          setTelegramAutoCover({ title: first.title || query, posterUrl: first.posterUrl, source: first.source || "Cover API" });
        } else if (!cancelled) {
          setTelegramAutoCover(null);
        }
      } catch (e) {
        if (!cancelled) setTelegramCoverSearchError(e instanceof Error ? e.message : "Imeshindikana kutafuta cover.");
      } finally {
        if (!cancelled) setTelegramCoverSearchBusy(false);
      }
    }, 450);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [telegramPostTitle, telegramPostCategory]);


  const activeDevices = useMemo(() => devices.filter(d => !d.revoked_at && new Date(d.expires_at).getTime() > Date.now()), [devices]);
  const missingMovieCoverCount = useMemo(() => items.filter(item =>
    item.content_type === "movie" &&
    item.content_category === "movie" &&
    Boolean(item.telegram_source_url) &&
    !String(item.cover_url || "").trim()
  ).length, [items]);

  async function repairMissingCovers() {
    if (!supabase || coverRepairBusy) return;
    const missingIds = items.filter(item =>
      item.content_type === "movie" &&
      item.content_category === "movie" &&
      Boolean(item.telegram_source_url) &&
      !String(item.cover_url || "").trim()
    ).map(item => item.id);
    if (!missingIds.length) {
      setNotice("Movie zote za Telegram tayari zina cover.");
      return;
    }

    setCoverRepairBusy(true);
    setCoverRepairProgress("Inaandaa kutafuta cover za " + missingIds.length + " movie...");
    setError("");
    setNotice("");
    let updated = 0;
    let noMatch = 0;
    let providerErrors = 0;
    let unsearchable = 0;
    const providerErrorCounts: Record<string, number> = {};
    let failed = 0;
    try {
      const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
      if (sessionError || !sessionData.session) throw new Error("Ingia tena kwenye Admin Panel.");
      const batchSize = 200;
      const totalBatches = Math.ceil(missingIds.length / batchSize);
      const batchErrors: string[] = [];
      for (let offset = 0; offset < missingIds.length; offset += batchSize) {
        const batch = missingIds.slice(offset, offset + batchSize);
        const batchNumber = Math.floor(offset / batchSize) + 1;
        let result: { updated?: number; noMatch?: number; providerErrors?: number; unsearchable?: number; providerErrorCounts?: Record<string, number>; failed?: number } | null = null;
        let lastRequestError = "Cover service haijibu.";
        let fatalError = false;

        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const response = await fetch("/api/covers", {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: "Bearer " + sessionData.session.access_token,
              },
              body: JSON.stringify({ contentIds: batch }),
              signal: AbortSignal.timeout(58000),
            });
            const payload = await response.json().catch(() => ({}));
            if (!response.ok) {
              lastRequestError = String(payload.error || payload.details || "Cover repair haikufanikiwa (HTTP " + response.status + ").");
              if ([400, 401, 403].includes(response.status)) {
                fatalError = true;
                break;
              }
              if (attempt < 2) {
                await new Promise(resolve => window.setTimeout(resolve, 1200 * (attempt + 1)));
                continue;
              }
              break;
            }
            result = payload;
            break;
          } catch (requestError) {
            lastRequestError = requestError instanceof Error ? requestError.message : "Network error";
            if (attempt < 2) {
              await new Promise(resolve => window.setTimeout(resolve, 1200 * (attempt + 1)));
            }
          }
        }

        if (!result) {
          if (fatalError) throw new Error(lastRequestError);
          failed += batch.length;
          batchErrors.push("Fungu " + batchNumber + ": " + lastRequestError);
          setCoverRepairProgress(
            "Fungu " + batchNumber + "/" + totalBatches + " limekwama; linafuata fungu linalofuata. " +
            "Movie " + Math.min(offset + batch.length, missingIds.length) + "/" + missingIds.length +
            " · Zilizowekwa " + updated + " · Hazikupatikana " + noMatch +
            " · Majina yasiyotambulika " + unsearchable +
            " · API errors " + providerErrors + " · Zilizoshindwa " + failed
          );
          continue;
        }

        updated += Number(result.updated) || 0;
        noMatch += Number(result.noMatch) || 0;
        providerErrors += Number(result.providerErrors) || 0;
        unsearchable += Number(result.unsearchable) || 0;
        for (const [provider, count] of Object.entries(result.providerErrorCounts || {})) {
          providerErrorCounts[provider] = (providerErrorCounts[provider] || 0) + Number(count || 0);
        }
        failed += Number(result.failed) || 0;
        setCoverRepairProgress(
          "Fungu " + batchNumber + "/" + totalBatches + " limekamilika (" + batch.length + " movie). " +
          "Movie " + Math.min(offset + batch.length, missingIds.length) + "/" + missingIds.length +
          " · Zilizowekwa " + updated + " · Hazikupatikana " + noMatch +
          " · Majina yasiyotambulika " + unsearchable +
          " · API errors " + providerErrors + " · Zilizoshindwa " + failed
        );
      }
      const providerSummary = Object.entries(providerErrorCounts).map(([name, count]) => name + ": " + count).join(", ");
      const completionMessage = "Cover repair imekamilika. Zilizowekwa: " + updated +
        " · Hazikupatikana kweli: " + noMatch +
        " · Majina yasiyotambulika: " + unsearchable +
        " · Makosa ya huduma za cover: " + providerErrors +
        (providerSummary ? " (" + providerSummary + ")" : "") +
        " · Hitilafu za database: " + failed +
        (batchErrors.length ? " · Mafungu yaliyokwama: " + batchErrors.length + ". Bonyeza repair tena kusindika zilizobaki." : ".");
      setCoverRepairProgress("Imekamilika: " + missingIds.length + "/" + missingIds.length + " movie zimechunguzwa.");
      setNotice(completionMessage);
      if (batchErrors.length) setError(batchErrors.slice(0, 4).join(" | "));
      // Refresh is deliberately detached: a slow full-catalog/analytics refresh must
      // not keep the repair button spinning after all batches have completed.
      void refresh().catch(refreshError => {
        setError(refreshError instanceof Error ? "Cover repair imekamilika, lakini refresh imeshindwa: " + refreshError.message : "Cover repair imekamilika, lakini refresh imeshindwa.");
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Imeshindikana kurekebisha movie covers.");
    } finally {
      setCoverRepairBusy(false);
      setCoverRepairProgress("");
    }
  }

  async function deleteContent(item: HubContent) {
    if (!supabase || !window.confirm("Futa " + item.title + " kwenye ETUZA HUB?")) return;
    setSaving(true);
    if (item.media_path) await supabase.storage.from("hub-media").remove([item.media_path]);
    const { error: deleteError } = await supabase.from("hub_content").delete().eq("id", item.id);
    setSaving(false);
    if (deleteError) setError("Imeshindikana kufuta: " + deleteError.message);
    else { setNotice("Maudhui yamefutwa."); await refresh(); }
  }

  async function togglePublished(item: HubContent) {
    if (!supabase) return;
    const { error: updateError } = await supabase.from("hub_content").update({ is_published: !item.is_published, updated_at: new Date().toISOString() }).eq("id", item.id);
    if (updateError) setError(updateError.message);
    else { setNotice(item.is_published ? "Maudhui yamefichwa kwa watumiaji." : "Maudhui yamechapishwa."); await refresh(); }
  }

  async function updateAccessCodeRequirement(enabled: boolean) {
    if (!supabase) return;
    setAccessCodeSettingBusy(true); setError(""); setNotice("");
    try {
      const { error: updateError } = await supabase.from("hub_app_settings")
        .update({ require_access_code: enabled, updated_at: new Date().toISOString() })
        .eq("id", "global");
      if (updateError) throw updateError;
      setRequireAccessCode(enabled);
      setNotice(enabled
        ? "Access Code imewashwa. Watumiaji watahitaji code kabla ya ku-stream au ku-download."
        : "Access Code imezimwa. Watumiaji wataweza ku-stream na ku-download bila code.");
    } catch (e) {
      setError("Imeshindikana kubadilisha Access Code: " + (e instanceof Error ? e.message : "Database error"));
    } finally { setAccessCodeSettingBusy(false); }
  }

  async function createCode() {
    if (!supabase) return;
    const seconds = duration === "custom" ? Math.round(Number(customDays) * 86400) : Number(duration);
    const devicesAllowed = Math.round(Number(deviceLimit));
    if (!Number.isFinite(seconds) || seconds < 60 || seconds > 31536000 || !Number.isInteger(devicesAllowed) || devicesAllowed < 1 || devicesAllowed > 100) {
      setError("Muda uwe kati ya dakika 1 na mwaka 1, na idadi ya vifaa iwe 1–100."); return;
    }
    setSaving(true); setError(""); setNotice(""); setNewCode("");
    try {
      const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      const raw = Array.from(bytes, b => alphabet[b & 31]).join("");
      const code = "ETZH-" + raw.match(/.{1,4}/g)!.join("-");
      const codeHash = await hashCode(code);
      const { error: insertError } = await supabase.from("hub_access_codes").insert({
        code_hash: codeHash,
        duration_seconds: seconds,
        device_limit: devicesAllowed,
        redeem_by: new Date(Date.now() + 30 * 86400000).toISOString(),
        created_by: userId,
      });
      if (insertError) throw insertError;
      setNewCode(code);
      setNotice("Access code imetengenezwa. Nakili sasa; plaintext haitahifadhiwa tena.");
      await refresh();
    } catch (e) {
      setError("Imeshindikana kutengeneza code: " + (e instanceof Error ? e.message : "Database error"));
    } finally { setSaving(false); }
  }

  async function revokeCode(id: string) {
    if (!supabase || !window.confirm("Futa access code hii?")) return;
    const { error: updateError } = await supabase.from("hub_access_codes").update({ revoked_at: new Date().toISOString() }).eq("id", id);
    if (updateError) setError(updateError.message);
    else { setNotice("Access code imefutwa."); await refresh(); }
  }

  async function revokeDevice(id: string) {
    if (!supabase || !window.confirm("Ondoa ruhusa ya kifaa hiki?")) return;
    const now = new Date().toISOString();
    const { error: updateError } = await supabase.from("hub_device_access").update({ revoked_at: now, expires_at: now }).eq("id", id);
    if (updateError) setError(updateError.message);
    else { setNotice("Kifaa kimezuiwa."); await refresh(); }
  }

  function codeStatus(code: HubCode) {
    if (code.revoked_at) return "Imefutwa";
    if (new Date(code.redeem_by).getTime() <= Date.now()) return "Muda wa kutumia code umeisha";
    const bound = devices.filter(d => d.access_code_id === code.id);
    if (bound.some(d => !d.revoked_at && new Date(d.expires_at).getTime() > Date.now())) return "Inatumika";
    if (bound.length >= code.device_limit) return "Vifaa vimejaa";
    return "Tayari";
  }

  return (
    <div className="hub-admin">
      <div className="hub-head">
        <div><div className="hub-eyebrow">ETUZA HUB CONTROL</div><h1>ETUZA HUB</h1><p>Simamia movies, files, access codes na vifaa. Data hizi ziko tofauti na za VPN.</p></div>
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
          <button className="hub-button primary" onClick={() => void repairMissingCovers()} disabled={coverRepairBusy || missingMovieCoverCount === 0}>
            {coverRepairBusy ? "Inarekebisha covers..." : "Rekebisha covers (" + missingMovieCoverCount + ")"}
          </button>
          <button className="hub-button secondary" onClick={() => void refresh()} disabled={loading || coverRepairBusy}>↻ Refresh</button>
        </div>
      </div>
      {notice && <div className="hub-alert success">{notice}<button onClick={() => setNotice("")}>×</button></div>}
      {error && <div className="hub-alert error">{error}<button onClick={() => setError("")}>×</button></div>}
      {coverRepairProgress && <div className="hub-alert success">{coverRepairProgress}</div>}

      <div className="hub-stats">
        <div><span>Maudhui yote</span><b>{items.length}</b></div>
        <div><span>Yaliyochapishwa</span><b>{items.filter(i => i.is_published).length}</b></div>
        <div><span>Access codes</span><b>{codes.length}</b></div>
        <div><span>Vifaa vyenye access hai</span><b>{activeDevices.length}</b></div>
      </div>

      <section className="hub-panel">
        <div className="hub-section-title">
          <div><h2>Streaming & Downloads Analytics</h2><p>Inaonyesha kifaa kilichoanzisha stream au download. Kifaa kimoja huhesabiwa mara moja kwa movie na aina ya kitendo kwa siku.</p></div>
          <span className="hub-count">{mediaEvents.length} matukio ya karibuni</span>
        </div>
        <div className="hub-stats">
          <div><span>Streaming</span><b>{mediaEventTotals.streams}</b></div>
          <div><span>Downloads</span><b>{mediaEventTotals.downloads}</b></div>
        </div>
        {analyticsError && <div className="hub-alert error">{analyticsError}</div>}
        {mediaEvents.length === 0 ? <div className="hub-empty">{analyticsError ? "Takwimu hazijapatikana." : "Bado hakuna stream au download iliyorekodiwa."}</div> : (
          <div className="hub-table-wrap">
            <table>
              <thead><tr><th>Aina</th><th>Movie / File</th><th>Kifaa</th><th>Device ID</th><th>Muda</th></tr></thead>
              <tbody>
                {mediaEvents.map(event => <tr key={event.id}>
                  <td><span className={event.action === "stream" ? "hub-status active" : "hub-status"}>{event.action === "stream" ? "STREAM" : "DOWNLOAD"}</span></td>
                  <td>{event.content_title}</td>
                  <td>{event.device_label || "Android device"}</td>
                  <td><span className="hub-device-id" title={event.device_id}>{event.device_id}</span></td>
                  <td>{dateText(event.occurred_at)}</td>
                </tr>)}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="hub-panel hub-telegram-panel">
        <div className="hub-section-title">
          <div><h2>Telegram MTProto Connection</h2><p>Unganisha akaunti ya Telegram ya ETUZA HUB. Credentials na SESSION hubaki server-side na husimbwa kabla ya kuhifadhiwa.</p></div>
          <span className={telegramState.status === "connected" ? "hub-status active" : "hub-status"}>
            {telegramState.status === "connected" ? "Connected" : telegramState.status === "password_required" ? "2FA required" : telegramState.status === "code_sent" ? "Code sent" : telegramState.status === "credentials_saved" ? "Ready to connect" : "Not configured"}
          </span>
        </div>
        {telegramNotice && <div className="hub-alert success">{telegramNotice}<button onClick={() => setTelegramNotice("")}>×</button></div>}
        {telegramError && <div className="hub-alert error">{telegramError}<button onClick={() => setTelegramError("")}>×</button></div>}

        <form className="hub-form hub-telegram-form" onSubmit={saveTelegramCredentials}>
          <label>Telegram API ID
            <input inputMode="numeric" value={telegramApiId} onChange={e => setTelegramApiId(e.target.value)} placeholder="Weka API ID yako" required />
          </label>
          <label>Telegram API HASH
            <input type="password" autoComplete="new-password" value={telegramApiHash} onChange={e => setTelegramApiHash(e.target.value)} placeholder="Weka API HASH yako" required />
          </label>
          <div className="hub-form-actions">
            <button className="hub-button primary" type="submit" disabled={telegramBusy}>
              {telegramBusy ? "Inahifadhi..." : "Hifadhi API ID / HASH"}
            </button>
            <small className="hub-telegram-hint">API HASH haionyeshwi tena baada ya kuhifadhi. Usiweke API HASH au SESSION kwenye APK.</small>
          </div>
        </form>

        {telegramState.status === "connected" ? (
          <div className="hub-telegram-connected">
            <div><strong>{telegramState.displayName || "Telegram account"}</strong><span>{telegramState.telegramUsername ? "@" + telegramState.telegramUsername : telegramState.phoneMask || "Akaunti imeunganishwa"}</span><small>SESSION imehifadhiwa kwa encryption kwenye backend.</small></div>
            <button className="hub-button danger" type="button" onClick={() => void disconnectTelegram()} disabled={telegramBusy}>Disconnect Telegram</button>
          </div>
        ) : telegramState.status === "code_sent" ? (
          <form className="hub-telegram-step" onSubmit={verifyTelegramCode}>
            <p>Code imetumwa kwa {telegramState.phoneMask || "namba uliyoingiza"}. {telegramState.codeDelivery === "telegram_app" ? "Angalia ujumbe wa Telegram." : "Angalia Telegram au SMS."}</p>
            <label>Telegram verification code<input inputMode="numeric" autoComplete="one-time-code" value={telegramCode} onChange={e => setTelegramCode(e.target.value)} placeholder="Ingiza code" required /></label>
            <button className="hub-button primary" type="submit" disabled={telegramBusy || !telegramCode.trim()}>{telegramBusy ? "Inathibitisha..." : "Thibitisha code"}</button>
          </form>
        ) : telegramState.status === "password_required" ? (
          <form className="hub-telegram-step" onSubmit={verifyTelegramPassword}>
            <p>Code imekubaliwa. Akaunti ina Two-Step Verification.</p>
            <label>Two-Step Verification password<input type="password" autoComplete="current-password" value={telegramPassword} onChange={e => setTelegramPassword(e.target.value)} placeholder="Telegram 2FA password" required /></label>
            <button className="hub-button primary" type="submit" disabled={telegramBusy || !telegramPassword}>{telegramBusy ? "Inathibitisha..." : "Thibitisha password"}</button>
          </form>
        ) : telegramState.configured ? (
          <form className="hub-telegram-step" onSubmit={sendTelegramCode}>
            <p>API credentials zipo tayari. Weka namba ya simu ya akaunti ya Telegram unayotaka kuunganisha.</p>
            <label>Phone number (international format)<input type="tel" autoComplete="tel" value={telegramPhone} onChange={e => setTelegramPhone(e.target.value)} placeholder="+2557XXXXXXXX" required /></label>
            <button className="hub-button primary" type="submit" disabled={telegramBusy || !telegramPhone.trim()}>{telegramBusy ? "Inatuma code..." : "Tuma Telegram login code"}</button>
          </form>
        ) : (
          <div className="hub-telegram-step"><p>Weka API ID na API HASH uliopata kupitia my.telegram.org, kisha hifadhi ili kuanza kuunganisha akaunti.</p></div>
        )}
        <div className="hub-telegram-step">
          <h3>Telegram MTProxy (server-side)</h3>
          <p>Proxy hii itatumika na Vercel kwa ku-login, ku-import na ku-stream media kutoka Telegram. Haitatumwa kwenye APK za watumiaji.</p>
          <form className="hub-form" onSubmit={saveTelegramProxy}>
            <label className="wide">
              <span className="hub-telegram-hint">Hali ya proxy</span>
              <span style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <input type="checkbox" checked={telegramProxyEnabled} onChange={e => setTelegramProxyEnabled(e.target.checked)} />
                <strong>{telegramProxyEnabled ? "ON — tumia MTProxy" : "OFF — tumia direct connection"}</strong>
              </span>
            </label>
            <label>MTProxy host / server
              <input value={telegramProxyHost} onChange={e => setTelegramProxyHost(e.target.value)} placeholder="proxy host au IP" />
            </label>
            <label>Port
              <input inputMode="numeric" type="number" min="1" max="65535" value={telegramProxyPort} onChange={e => setTelegramProxyPort(e.target.value)} placeholder="443" />
            </label>
            <label className="wide">MTProxy secret
              <input type="password" autoComplete="new-password" value={telegramProxySecret} onChange={e => setTelegramProxySecret(e.target.value)} placeholder={telegramState.proxyConfigured ? "Secret imehifadhiwa kwa usalama — acha tupu kuitunza" : "Bandika secret ya MTProxy hapa"} />
              <small>Secret haisomwi tena kutoka server; ikiwekwa mpya husimbwa kabla ya kuhifadhiwa.</small>
            </label>
            <div className="hub-form-actions">
              <button className="hub-button primary" type="submit" disabled={telegramProxyBusy}>
                {telegramProxyBusy ? "Inahifadhi..." : "Hifadhi mipangilio ya proxy"}
              </button>
              <button className="hub-button secondary" type="button" onClick={() => void testTelegramProxy()} disabled={telegramProxyBusy || !telegramState.proxyConfigured || !telegramProxyEnabled || telegramState.status !== "connected"}>
                {telegramProxyBusy ? "Inajaribu..." : "Jaribu muunganisho"}
              </button>
              <small className="hub-telegram-hint">
                Hali: {telegramProxyEnabled ? "ON" : "OFF"} · {telegramState.proxyConfigured ? "Proxy imehifadhiwa" : "Proxy bado haijasanidiwa"}.
              </small>
            </div>
          </form>
        </div>
      </section>

      <TelegramChannelImport onImported={refresh} />

      <section className="hub-panel hub-telegram-import-panel">
        <div className="hub-section-title">
          <div><h2>Import Telegram post</h2><p>Bandika link ya Telegram post. ETUZA HUB itahifadhi link na taarifa tu; video, picha na file zitabaki Telegram.</p></div>
        </div>
        {telegramState.status === "connected" ? (
          <form className="hub-form" onSubmit={importTelegramPost}>
            <label className="wide">Telegram post link
              <input type="url" value={telegramPostUrl} onChange={e => setTelegramPostUrl(e.target.value)} placeholder="https://t.me/channel/123" required />
            </label>
            <label className="wide">Jina la maudhui (hiari)
              <input value={telegramPostTitle} onChange={e => setTelegramPostTitle(e.target.value)} maxLength={160} placeholder="Tumia jina/caption kutoka Telegram kama utaacha wazi" />
            </label>
            <div className="wide hub-telegram-auto-cover">
              {telegramCoverSearchBusy ? <p className="hub-telegram-hint">Inatafuta cover moja kwa moja kupitia APIs...</p>
                : telegramAutoCover ? <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
                  <img src={telegramAutoCover.posterUrl} alt={telegramAutoCover.title} style={{ width: 104, maxHeight: 150, objectFit: "cover", borderRadius: 8 }} />
                  <div><strong>Cover imepatikana automatic</strong><p>{telegramAutoCover.title}</p><small>Chanzo: {telegramAutoCover.source}. Itahifadhiwa pamoja na Telegram post.</small></div>
                </div>
                : telegramCoverSearchError ? <p className="hub-telegram-hint">{telegramCoverSearchError}</p>
                : telegramPostTitle.trim().length >= 2 ? <p className="hub-telegram-hint">Cover haijapatikana bado. Unaweza kuendelea; mfumo utajaribu tena wakati wa ku-import.</p>
                : <p className="hub-telegram-hint">Andika jina la movie/series/anime hapo juu; cover itatafutwa na kuonekana hapa bila kubonyeza kitufe.</p>}
            </div>
            <label>Aina ya maudhui
              <select value={telegramPostCategory} onChange={e => setTelegramPostCategory(e.target.value as typeof telegramPostCategory)}>
                <option value="movie">Movie</option><option value="tv_series">TV Series / Tamthilia</option><option value="anime">Anime</option>
              </select>
            </label>
            <label className="wide">Telegram Cover Post Link (hiari)
              <input type="url" value={telegramPostCoverLink} onChange={e => setTelegramPostCoverLink(e.target.value)} placeholder="https://t.me/channel/456" />
              <small>Bandika link ya post ya Telegram yenye picha ya cover. Mfumo uta-fetch picha hiyo na kuihifadhi kama cover ya movie hii pekee. Ikiwa huna link, cover APIs zitatumika. Link hii ina kipaumbele kuliko picha ya kuchagua kwenye simu.</small>
            </label>
            <div className="hub-form-actions">
              <button className="hub-button primary" type="submit" disabled={telegramImportBusy || !telegramPostUrl.trim()}>
                {telegramImportBusy ? "Inaingiza post..." : "＋ Import Telegram post"}
              </button>
              <small>Hakuna video au document inayopakiwa Supabase. Simu ya mtumiaji ita-load post kutoka Telegram kwa internet yake. Public Telegram posts ndizo zinaweza ku-embed.</small>
            </div>
          </form>
        ) : (
          <div className="hub-empty">Unganisha Telegram kwenye paneli iliyo juu kabla ya ku-import post.</div>
        )}
      </section>

      <section className="hub-panel">
        <div className="hub-section-title"><div><h2>Maudhui yaliyopo</h2><p>Admin pekee anaweza kuongeza, kuficha, au kufuta maudhui.</p></div><span className="hub-count">{items.length} items</span></div>
        {loading ? <div className="hub-empty">Inapakia...</div> : items.length === 0 ? <div className="hub-empty">Bado hakuna maudhui. Tumia Import Telegram post hapo juu kuongeza maudhui.</div> : <div className="hub-content-grid">
          {items.map(item => <article className="hub-content-card" key={item.id}>
            {item.cover_url ? <img src={item.cover_url} alt="" /> : <div className="hub-cover-placeholder">ETUZA HUB</div>}
            <div className="hub-card-body"><span className="hub-type">{item.content_category === "tv_series" ? "TV SERIES" : item.content_category === "anime" ? "ANIME" : item.content_category === "game" ? (item.sub_category === "pc_game" ? "PC GAME" : "ANDROID GAME") : item.content_category === "movie" ? (item.sub_category === "tanzania_movie" ? "TANZANIA MOVIE" : "OTHER MOVIE") : item.content_type.toUpperCase()}{item.is_trending ? " · TRENDING" : ""}</span><h3>{item.title}</h3><p>{item.description || "Hakuna maelezo."}</p><small>{item.telegram_source_url ? "Telegram import" : item.media_path ? item.file_name || "Uploaded media" : item.media_url ? "External / Telegram link" : "No media link"}</small>
              <div className="hub-card-actions"><button className="hub-button secondary" onClick={() => void togglePublished(item)}>{item.is_published ? "Ficha" : "Chapisha"}</button><button className="hub-button danger" onClick={() => void deleteContent(item)} disabled={saving}>Futa</button></div>
            </div>
          </article>)}
        </div>}
      </section>

      <section className="hub-panel">
        <div className="hub-section-title">
          <div><h2>Udhibiti wa Access Code</h2><p>Washa au zima ulazima wa code kwa watumiaji wote wa ETUZA HUB.</p></div>
          <label className="hub-access-toggle" style={{ display: "flex", alignItems: "center", gap: 12, cursor: accessCodeSettingBusy ? "wait" : "pointer" }}>
            <input type="checkbox" checked={requireAccessCode} disabled={accessCodeSettingBusy} onChange={e => void updateAccessCodeRequirement(e.target.checked)} />
            <strong>{accessCodeSettingBusy ? "Inahifadhi..." : requireAccessCode ? "ON — Code inahitajika" : "OFF — Bila code"}</strong>
          </label>
        </div>
        <p className="hub-telegram-hint">{requireAccessCode
          ? "Access code inahitajika kabla ya mtumiaji kuanza stream au download. Codes ulizotengeneza zinaendelea kuhifadhiwa."
          : "Access code haihitajiki kwa sasa. Watumiaji wote wanaweza ku-stream na ku-download bila kuingiza code; codes za zamani hazijafutwa."}</p>
      </section>

      <section className="hub-panel">
        <div className="hub-section-title"><div><h2>Tengeneza access code</h2><p>Code inaanza kuhesabu muda kifaa kinapoitumia mara ya kwanza. Code inaweza kufunguliwa kwa idadi ya vifaa uliyochagua.</p></div></div>
        <div className="hub-code-form">
          <label>Muda wa access<select value={duration} onChange={e => setDuration(e.target.value)}><option value="604800">Wiki 1</option><option value="2592000">Mwezi 1 (siku 30)</option><option value="7776000">Miezi 3</option><option value="31536000">Mwaka 1</option><option value="custom">Muda maalumu</option></select></label>
          {duration === "custom" && <label>Muda (siku)<input type="number" min="1" max="365" value={customDays} onChange={e => setCustomDays(e.target.value)} /></label>}
          <label>Idadi ya vifaa<input type="number" min="1" max="100" value={deviceLimit} onChange={e => setDeviceLimit(e.target.value)} /></label>
          <button className="hub-button primary" onClick={() => void createCode()} disabled={saving}>{saving ? "Inatengeneza..." : "＋ Tengeneza code"}</button>
        </div>
        {newCode && <div className="hub-new-code"><div><span>CODE MPYA — NAKILI SASA</span><strong>{newCode}</strong></div><button className="hub-button secondary" onClick={() => { void navigator.clipboard.writeText(newCode).then(() => setNotice("Code imenakiliwa.")); }}>Nakili code</button></div>}
      </section>

      <section className="hub-panel">
        <div className="hub-section-title"><div><h2>Access codes</h2><p>Code zilizotengenezwa, hali yake na mipaka ya vifaa.</p></div></div>
        {codes.length === 0 ? <div className="hub-empty">Bado hakuna access codes.</div> : <div className="hub-table-wrap"><table><thead><tr><th>Hali</th><th>Muda</th><th>Vifaa</th><th>Redeem kabla ya</th><th>Imetengenezwa</th><th></th></tr></thead><tbody>
          {codes.map(code => <tr key={code.id}><td><span className="hub-status">{codeStatus(code)}</span></td><td>{durationText(code.duration_seconds)}</td><td>{devices.filter(d => d.access_code_id === code.id).length}/{code.device_limit}</td><td>{dateText(code.redeem_by)}</td><td>{dateText(code.created_at)}</td><td>{!code.revoked_at && new Date(code.redeem_by).getTime() > Date.now() && <button className="hub-button danger small" onClick={() => void revokeCode(code.id)}>Futa code</button>}</td></tr>)}
        </tbody></table></div>}
      </section>

      <section className="hub-panel">
        <div className="hub-section-title"><div><h2>Vifaa vya watumiaji</h2><p>Orodha ya vifaa vilivyowahi kutumia access code ya HUB.</p></div></div>
        {devices.length === 0 ? <div className="hub-empty">Hakuna kifaa kilichounganishwa bado.</div> : <div className="hub-table-wrap"><table><thead><tr><th>Kifaa</th><th>Device ID</th><th>Activated</th><th>Last seen</th><th>Inaisha</th><th>Hali</th><th></th></tr></thead><tbody>
          {devices.map(device => {
            const active = !device.revoked_at && new Date(device.expires_at).getTime() > Date.now();
            return <tr key={device.id}><td>{device.device_label || "Android device"}</td><td className="hub-device-id">{device.device_id}</td><td>{dateText(device.activated_at)}</td><td>{dateText(device.last_seen_at)}</td><td>{dateText(device.expires_at)}</td><td><span className={active ? "hub-status active" : "hub-status"}>{device.revoked_at ? "Imefutwa" : active ? "Active" : "Expired"}</span></td><td>{active && <button className="hub-button danger small" onClick={() => void revokeDevice(device.id)}>Zuia</button>}</td></tr>;
          })}
        </tbody></table></div>}
      </section>
    </div>
  );
}
