import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { supabase } from "./lib/supabase";

type Props = { onImported: () => Promise<void> | void };
type ImportResult = { id?: string; title: string; status: string; coverFound?: boolean; coverLink?: string; coverSaving?: boolean; coverError?: string; errorCode?: string | null; errorMessage?: string; aiStatus?: string; aiConfidence?: number | null };
type Totals = { pages: number; scanned: number; videos: number; imported: number; duplicates: number; failed: number; aiProcessed: number };
type ImportJob = { id: string; channel_url: string; status: string; scanned_count: number; recognized_count: number; imported_count: number; duplicate_count: number; failed_count: number; ai_processed_count: number; last_error?: string | null; retry_after?: string | null; lease_expires_at?: string | null; heartbeat_at?: string | null; updated_at?: string | null };

const emptyTotals: Totals = { pages: 0, scanned: 0, videos: 0, imported: 0, duplicates: 0, failed: 0, aiProcessed: 0 };

export default function TelegramChannelImport({ onImported }: Props) {
  const [channelUrl, setChannelUrl] = useState("");
  const [category, setCategory] = useState<"movie" | "android_game" | "pc_game">("movie");
  const [batchSize, setBatchSize] = useState("300");

  const [offsetId, setOffsetId] = useState(0);
  const [busy, setBusy] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [summary, setSummary] = useState("");
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");
  const [totals, setTotals] = useState<Totals>(emptyTotals);
  const [results, setResults] = useState<ImportResult[]>([]);
  const [activeJob, setActiveJob] = useState<ImportJob | null>(null);
  const stopRef = useRef(false);
  const workerKickRef = useRef(false);
  const lastWorkerKickRef = useRef(0);

  useEffect(() => {
    const client = supabase;
    if (!client) return;
    let alive = true;
    const refreshJobs = async () => {
      const { data } = await client.from("hub_import_jobs").select("*").order("updated_at", { ascending: false }).order("created_at", { ascending: false }).limit(20);
      if (!alive || !data?.length) return;
      const job = data.find((item: ImportJob) => item.status === "running") ||
        data.find((item: ImportJob) => item.status === "queued") || data[0];
      setActiveJob(job as ImportJob);
      // A queued job is never supposed to need another button press. If a
      // serverless continuation was interrupted, the open admin panel nudges
      // the worker again automatically, with a cooldown to avoid duplicates.
      const heartbeat = job.heartbeat_at || job.updated_at || "";
      const leaseExpired = job.lease_expires_at
        ? Date.now() > new Date(job.lease_expires_at).getTime()
        : Boolean(heartbeat && Date.now() - new Date(heartbeat).getTime() > 100000);
      const retryReady = !job.retry_after || Date.now() >= new Date(job.retry_after).getTime();
      const staleRunning = job.status === "running" && leaseExpired;
      if (((job.status === "queued" && retryReady) || staleRunning) &&
          !workerKickRef.current && Date.now() - lastWorkerKickRef.current > 20000) {
        workerKickRef.current = true;
        lastWorkerKickRef.current = Date.now();
        try {
          const { data: authData } = await client.auth.getSession();
          const token = authData.session?.access_token;
          if (token) {
            const response = await fetch("/api/telegram-channel-import", {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
              body: JSON.stringify({ action: "start_queue_worker" }),
            });
            if (!response.ok) {
              const payload = await response.json().catch(() => ({}));
              setError(String(payload.error || "Worker hajaanza tena. Mfumo utajaribu tena."));
            }
          }
        } catch {
          // Keep polling; a temporary network error should not stop the job.
        } finally {
          workerKickRef.current = false;
        }
      }
      if (["completed", "failed", "paused"].includes(job.status)) {
        setTotals({ pages: 0, scanned: Number(job.scanned_count) || 0, videos: Number(job.recognized_count) || 0, imported: Number(job.imported_count) || 0, duplicates: Number(job.duplicate_count) || 0, failed: Number(job.failed_count) || 0, aiProcessed: Number(job.ai_processed_count) || 0 });
        if (job.status === "completed") setSummary("Import ya background imekamilika. Posts " + job.scanned_count + " · Zilizoingizwa " + job.imported_count + " · Duplicate " + job.duplicate_count + " · Zilizoshindwa " + job.failed_count + ".");
        if (job.status === "failed") setError(job.last_error || "Import imeshindwa.");
      }
    };
    void refreshJobs();
    const timer = window.setInterval(() => { void refreshJobs(); }, 5000);
    return () => { alive = false; window.clearInterval(timer); };
  }, []);

  async function startBackgroundImport(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!supabase || !channelUrl.trim() || busy) return;
    setBusy(true); setError(""); setSummary("");
    try {
      const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
      if (sessionError || !sessionData.session) throw new Error("Ingia tena kwenye Admin Panel.");
      const rawLinks = channelUrl.split(/[\n,;]+/).map(value => value.trim()).filter(Boolean);
      const uniqueLinks = Array.from(new Set(rawLinks));
      if (!uniqueLinks.length) throw new Error("Weka angalau link moja ya public Telegram channel.");
      if (uniqueLinks.length > 20) throw new Error("Unaweza kuongeza channel zisizozidi 20 kwa mara moja.");
      const jobs = uniqueLinks.map(link => {
        let parsed: URL;
        try { parsed = new URL(link); } catch { throw new Error("Link si sahihi: " + link); }
        if (!["https:", "http:"].includes(parsed.protocol) || !["t.me", "www.t.me", "telegram.me", "www.telegram.me"].includes(parsed.hostname.toLowerCase())) {
          throw new Error("Tumia public Telegram link ya t.me: " + link);
        }
        const parts = parsed.pathname.split("/").filter(Boolean);
        const username = parts[0] === "s" ? parts[1] : parts[0];
        if (!username || !/^[a-zA-Z0-9_]{5,}$/.test(username)) throw new Error("Weka link ya public channel, si link ya post: " + link);
        return {
          created_by: sessionData.session.user.id,
          channel_url: "https://t.me/" + username,
          channel_username: username,
          category,
          status: "queued",
          batch_size: Math.max(5, Math.min(500, Number(batchSize) || 100)),
        };
      });
      const { data: pendingJobs, error: pendingError } = await supabase
        .from("hub_import_jobs")
        .select("*")
        .eq("category", category)
        .in("status", ["queued", "running"])
        .in("channel_url", jobs.map(job => job.channel_url));
      if (pendingError) throw new Error("Imeshindwa kukagua foleni iliyopo: " + pendingError.message);

      const alreadyActive = new Set(
        (pendingJobs || [])
          .filter((item: ImportJob) => item.status === "queued" || item.status === "running")
          .map((item: ImportJob) => item.channel_url)
      );
      const jobsToInsert = jobs.filter(job => !alreadyActive.has(job.channel_url));

      if (!jobsToInsert.length) {
        const existing = (pendingJobs || []).find((item: ImportJob) => item.status === "running") ||
          (pendingJobs || [])[0];
        if (existing) setActiveJob(existing as ImportJob);
        setSummary("Channel hizi tayari zipo kwenye foleni au zinaendelea. Sijaongeza kazi nyingine ya kurudia.");
        return;
      }

      const { data, error: insertError } = await supabase.from("hub_import_jobs").insert(jobsToInsert).select("*");
      if (insertError || !data?.length) throw new Error(insertError?.message || "Imeshindwa kuanzisha background imports.");

      const workerResponse = await fetch("/api/telegram-channel-import", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + sessionData.session.access_token,
        },
        body: JSON.stringify({ action: "start_queue_worker" }),
      });
      const workerPayload = await workerResponse.json().catch(() => ({}));
      if (!workerResponse.ok) {
        throw new Error("Channel zimewekwa foleni, lakini worker haijaanza: " + String(workerPayload.error || "Jaribu tena."));
      }

      setActiveJob(data[0] as ImportJob);
      const skippedActive = jobs.length - jobsToInsert.length;
      setSummary("Kazi za import za channel " + data.length + " zimeanzishwa. " +
        (skippedActive ? skippedActive + " zilikuwa tayari kwenye foleni na zimerukwa ili kuepuka duplicate. " : "") +
        "Worker anazichakata moja baada ya nyingine; progress itasasishwa hata ukifunga website au simu.");
      setHasMore(false);
      await onImported();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Imeshindikana kuanzisha import.");
    } finally { setBusy(false); }
  }

  async function runImport(event?: FormEvent<HTMLFormElement>, fromBeginning = false, importAll = true) {
    event?.preventDefault();
    if (!supabase || !channelUrl.trim() || busy) return;
    stopRef.current = false;
    setBusy(true);
    setError("");
    setSummary("");
    if (fromBeginning) {
      setOffsetId(0);
      setHasMore(false);
      setTotals(emptyTotals);
      setResults([]);
    }

    try {
      const { data, error: sessionError } = await supabase.auth.getSession();
      if (sessionError || !data.session) throw new Error("Ingia tena kwenye Admin Panel.");
      let cursor = fromBeginning ? 0 : offsetId;
      let more = true;
      let aggregate: Totals = fromBeginning ? { ...emptyTotals } : { ...totals };
      let latestAiWarning = "";
      let batchScanned = 0;

      while (more && (!stopRef.current || batchScanned > 0)) {
        const response = await fetch("/api/telegram-channel-import", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + data.session.access_token },
          body: JSON.stringify({ channelUrl: channelUrl.trim(), category, limit: Math.min(5, Math.max(1, Number(batchSize) - batchScanned)), offsetId: cursor }),
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(result.error || "Bulk import haikufanikiwa.");

        batchScanned += Number(result.scanned) || 0;
        aggregate = {
          pages: aggregate.pages + 1,
          scanned: aggregate.scanned + (Number(result.scanned) || 0),
          videos: aggregate.videos + (Number(result.videosFound) || 0),
          imported: aggregate.imported + (Number(result.imported) || 0),
          duplicates: aggregate.duplicates + (Number(result.duplicates) || 0),
          failed: aggregate.failed + (Number(result.failed) || 0),
          aiProcessed: aggregate.aiProcessed + (Number(result.aiProcessed) || 0),
        };
        setTotals(aggregate);
        const pageResults = Array.isArray(result.results) ? result.results as ImportResult[] : [];
        setResults(current => [...pageResults, ...current].slice(0, 100));
        const nextCursor = Number(result.nextOffsetId) || 0;
        more = Boolean(result.hasMore) && nextCursor > 0 && nextCursor !== cursor;
        cursor = nextCursor;
        setOffsetId(cursor);
        setHasMore(more);
        if (result.aiWarning) latestAiWarning = String(result.aiWarning);
        setProgress("Makundi " + aggregate.pages + " · Posts zilizokaguliwa " + aggregate.scanned + " · Video " + aggregate.videos + " · Zilizoingizwa " + aggregate.imported + " · AI imechambua " + aggregate.aiProcessed);
        if (batchScanned >= Number(batchSize)) batchScanned = 0;
        if (!importAll || !more || (stopRef.current && batchScanned === 0)) break;
      }

      const stopped = stopRef.current && more;
      setSummary(
        "Import " + (stopped ? "imesimamishwa" : more ? "inaendelea" : "imekamilika") +
        " · Posts: " + aggregate.scanned +
        " · Video: " + aggregate.videos +
        " · Zilizoingizwa: " + aggregate.imported +
        " · Zilizokuwepo: " + aggregate.duplicates +
        " · Zilizoshindwa: " + aggregate.failed +
        " · AI zilizochambuliwa: " + aggregate.aiProcessed +
        (latestAiWarning ? " · Tahadhari ya AI: " + latestAiWarning : "") +
        ". Video zimebaki Telegram; Supabase imehifadhi metadata na link pekee."
      );
      if (more) setHasMore(true);
      else setHasMore(false);
      await onImported();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Imeshindikana ku-import channel.");
      setHasMore(true);
    } finally {
      setBusy(false);
      setProgress("");
    }
  }

  async function saveTelegramCover(item: ImportResult, index: number) {
    if (!item.id || !item.coverLink?.trim() || !supabase) return;
    try {
      setResults(current => current.map((row, i) => i === index ? { ...row, coverSaving: true, coverError: "" } : row));
      const { data } = await supabase.auth.getSession();
      if (!data.session) throw new Error("Ingia tena kwenye Admin Panel.");
      const response = await fetch("/api/telegram-channel-import", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + data.session.access_token },
        body: JSON.stringify({ action: "update_cover", contentId: item.id, coverLink: item.coverLink.trim() }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || "Cover haijahifadhiwa.");
      setResults(current => current.map((row, i) => i === index ? { ...row, coverSaving: false, coverFound: true, coverError: "" } : row));
      await onImported();
    } catch (e) {
      const message = e instanceof Error ? e.message : "Imeshindikana kuhifadhi cover.";
      setResults(current => current.map((row, i) => i === index ? { ...row, coverSaving: false, coverError: message } : row));
    }
  }

  const retrySeconds = activeJob?.retry_after
    ? Math.max(0, Math.ceil((new Date(activeJob.retry_after).getTime() - Date.now()) / 1000))
    : 0;
  const heartbeatAgeSeconds = activeJob?.heartbeat_at
    ? Math.max(0, Math.floor((Date.now() - new Date(activeJob.heartbeat_at).getTime()) / 1000))
    : null;
  const workerHealth = !activeJob ? "" :
    activeJob.status === "completed" ? "Import imekamilika." :
    activeJob.status === "failed" ? "Worker imesimama baada ya retries. Kagua ujumbe wa hitilafu." :
    activeJob.status === "paused" ? "Import imesitishwa kwa makusudi." :
    activeJob.status === "queued" && retrySeconds > 0 ? "Retry/backoff inasubiri sekunde " + retrySeconds + "; worker atajaribu yenyewe." :
    activeJob.status === "queued" ? "Kazi iko foleni; auto-resume itamwamsha worker." :
    heartbeatAgeSeconds !== null && heartbeatAgeSeconds > 100 ? "Heartbeat imechelewa; lease ikishaisha worker ataanzishwa tena." :
    "Worker yuko hai; heartbeat sekunde " + (heartbeatAgeSeconds ?? 0) + " zilizopita.";

  const scanStatusTitle = !activeJob ? "" :
    activeJob.status === "running" ? "Inaendelea kuscan channel..." :
    activeJob.status === "queued" && retrySeconds > 0 ? "Bado inascan — inasubiri jaribio linalofuata..." :
    activeJob.status === "queued" ? "Bado inascan — kazi ipo kwenye foleni..." :
    activeJob.status === "completed" ? "Import imekamilika!" :
    activeJob.status === "failed" ? "Scan imesimama kwa hitilafu." :
    activeJob.status === "paused" ? "Import imesimamishwa." : "Hali ya scan: " + activeJob.status;
  const scanStatusDetail = !activeJob ? "" :
    activeJob.status === "completed"
      ? "Historia yote ya channel iliyopatikana imekaguliwa. Hakuna posts nyingine zilizobaki kwenye scan hii."
      : ["running", "queued"].includes(activeJob.status)
        ? "Usibonyeze Import tena. Mfumo unaendelea wenyewe kwenye background. Posts zilizokaguliwa: " + (activeJob.scanned_count || 0) + "; movies zilizotambuliwa: " + (activeJob.recognized_count || 0) + "."
        : activeJob.last_error || "";

  return (
    <section className="hub-panel hub-telegram-import-panel">
      <div className="hub-section-title">
        <div><h2>Import Telegram Channel nzima</h2><p>Weka public channel link. Bonyeza mara moja kuingiza video posts zote hadi mwisho wa channel. Mfumo hutumia ETUZA AI kusafisha majina kwa Kiingereza, kutambua miaka na sehemu za franchise; cover APIs hutumika kama fallback. Media yenyewe itabaki Telegram.</p></div>
      </div>
      {error && <div className="hub-alert error">{error}<button type="button" onClick={() => setError("")}>×</button></div>}
      {summary && <div className="hub-alert success">{summary}</div>}
      {progress && <div className="hub-alert success">{progress}</div>}
      {activeJob && <>
        <div className={"hub-alert " + (activeJob.status === "failed" ? "error" : "success")}>
          <strong>{scanStatusTitle}</strong> {scanStatusDetail}
        </div>
        <div className="hub-alert success">Background job: {activeJob.status} · Posts {activeJob.scanned_count || 0} · Zilizotambuliwa {activeJob.recognized_count || 0} · Zilizoingizwa {activeJob.imported_count || 0} · Duplicate {activeJob.duplicate_count || 0} · Zilizoshindwa {activeJob.failed_count || 0} · AI {activeJob.ai_processed_count || 0}</div>
        <div className={"hub-alert " + (activeJob.status === "failed" ? "error" : "success")}>
          <strong>Worker Health:</strong> {workerHealth}
          {activeJob.last_error ? " · Sababu: " + activeJob.last_error : ""}
        </div>
      </>}

      <form className="hub-form" onSubmit={startBackgroundImport}>
        <label className="wide">Telegram public channel links (weka link moja kwa kila mstari)
          <textarea rows={4} value={channelUrl} onChange={e => { setChannelUrl(e.target.value); setOffsetId(0); setHasMore(false); setTotals(emptyTotals); setResults([]); }} placeholder={"https://t.me/channel_one\nhttps://t.me/channel_two\nhttps://t.me/channel_three"} required />
          <small>Unaweza kuongeza hadi channel 20 kwa mara moja. Link za public channel tu; channel zitawekwa foleni moja baada ya nyingine.</small>
        </label>
        <label>Aina ya maudhui
          <select value={category} onChange={e => setCategory(e.target.value as typeof category)}>
            <option value="movie">Movies</option><option value="android_game">Android Games</option><option value="pc_game">PC Games</option>
          </select>
        </label>
        <label>Posts kwa kila kundi
          <select value={batchSize} onChange={e => setBatchSize(e.target.value)}>
            <option value="50">50 posts</option><option value="100">100 posts</option><option value="200">200 posts</option><option value="300">300 posts</option>
          </select>
        </label>
        <div className="hub-form-actions">
          <button className="hub-button primary" type="submit" disabled={busy || !channelUrl.trim() || Boolean(activeJob && ["queued", "running"].includes(activeJob.status))}>
            {busy ? "Inaweka kazi..." : activeJob && ["queued", "running"].includes(activeJob.status) ? "Import inaendelea yenyewe..." : "＋ Anzisha background import ya movies"}
          </button>
          <button className="hub-button secondary" type="button" onClick={() => void runImport(undefined, false, true)} disabled={busy || !hasMore}>
            Endelea / Resume import yote
          </button>
          {busy && <button className="hub-button secondary" type="button" onClick={() => { stopRef.current = true; }}>Simamisha baada ya kundi hili</button>}
          <small>Bonyeza mara moja tu. Mfumo hujianzisha tena kiotomatiki kama worker atasimama katikati; huhitaji kubonyeza Import tena. Hakuna kikomo cha jumla cha posts. Media hubaki Telegram; Supabase huhifadhi metadata na link pekee.</small>
        </div>
      </form>
      {(totals.pages > 0) && <div className="hub-alert success">Jumla mpaka sasa: {totals.imported} movie zimeingizwa · {totals.duplicates} duplicate · {totals.failed} zimeshindwa · {totals.aiProcessed} zimechambuliwa na AI.</div>}
      {results.length > 0 && <div className="hub-table-wrap"><table><thead><tr><th>Movie</th><th>Hali</th><th>AI</th><th>Cover</th></tr></thead><tbody>
        {results.map((item, index) => <tr key={item.id || item.title + index}><td>{item.title}</td><td>{item.status === "imported" ? "Imeingizwa" : item.status === "duplicate" ? "Ilikuwepo" : "Imeshindwa"}{item.errorMessage && <small style={{ display: "block", color: "#ff9a9a", maxWidth: 260, whiteSpace: "normal" }}>{item.errorCode ? item.errorCode + ": " : ""}{item.errorMessage}</small>}</td><td>{item.aiStatus === "cleaned" ? "Imesafishwa" : item.aiStatus === "review" ? "Kagua jina" : "Original"}{typeof item.aiConfidence === "number" ? " (" + Math.round(item.aiConfidence * 100) + "%)" : ""}</td><td>{item.coverFound ? "Imepatikana" : "Haipo"}{item.status === "imported" && item.id && <div style={{ minWidth: 210, marginTop: 6 }}><input type="url" value={item.coverLink || ""} placeholder="https://t.me/channel/123" onChange={e => setResults(current => current.map((row, i) => i === index ? { ...row, coverLink: e.target.value, coverError: "" } : row))} /><button type="button" className="hub-button secondary" disabled={item.coverSaving || !item.coverLink?.trim()} onClick={() => void saveTelegramCover(item, index)}>{item.coverSaving ? "Inahifadhi..." : "Weka Telegram cover"}</button>{item.coverError && <small style={{ color: "#ff9a9a" }}>{item.coverError}</small>}</div>}</td></tr>)}
      </tbody></table></div>}
    </section>
  );
}
