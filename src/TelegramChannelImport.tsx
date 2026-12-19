import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { supabase } from "./lib/supabase";

type Props = { onImported: () => Promise<void> | void };
type ImportResult = { id?: string; title: string; status: string; coverFound?: boolean; coverLink?: string; coverSaving?: boolean; coverError?: string; errorCode?: string | null; errorMessage?: string; aiStatus?: string; aiConfidence?: number | null };
type Totals = { pages: number; scanned: number; videos: number; imported: number; duplicates: number; failed: number; aiProcessed: number };
type ImportJob = { id: string; channel_url: string; status: string; scanned_count: number; recognized_count: number; imported_count: number; duplicate_count: number; failed_count: number; ai_processed_count: number; last_error?: string | null; completed_at?: string | null };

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

  useEffect(() => {
    const client = supabase;
    if (!client) return;
    let alive = true;
    const refreshJobs = async () => {
      const { data } = await client.from("hub_import_jobs").select("*").order("created_at", { ascending: false }).limit(5);
      if (!alive || !data?.length) return;
      const job = data.find((item: ImportJob) => ["queued", "running"].includes(item.status)) || data[0];
      setActiveJob(job as ImportJob);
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
      const parsed = new URL(channelUrl.trim());
      const parts = parsed.pathname.split("/").filter(Boolean);
      const username = parts[0] === "s" ? parts[1] : parts[0];
      if (!username || !/^[a-zA-Z0-9_]{5,}$/.test(username)) throw new Error("Weka link sahihi ya public Telegram channel.");
      const canonicalChannelUrl = "https://t.me/" + username;
      const { data: active, error: activeError } = await supabase.from("hub_import_jobs")
        .select("*")
        .eq("channel_url", canonicalChannelUrl)
        .eq("category", category)
        .in("status", ["queued", "running"])
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (activeError) throw new Error(activeError.message);

      if (active) {
        setActiveJob(active as ImportJob);
        setSummary(active.completed_at
          ? "Channel hii tayari inafuatiliwa. Movie mpya zitaongezwa bila kugusa zilizopo."
          : "Import ya channel hii tayari inaendelea; itaendelea na cursor iliyohifadhiwa.");
      } else {
        const { data: previous, error: previousError } = await supabase.from("hub_import_jobs")
          .select("*")
          .eq("channel_url", canonicalChannelUrl)
          .eq("category", category)
          .eq("status", "completed")
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        if (previousError) throw new Error(previousError.message);

        if (previous) {
          const { data: resumed, error: resumeError } = await supabase.from("hub_import_jobs")
            .update({
              status: "queued",
              completed_at: null,
              last_error: null,
              retry_after: null,
              lease_expires_at: null,
              updated_at: new Date().toISOString(),
            })
            .eq("id", previous.id)
            .select("*")
            .single();
          if (resumeError || !resumed) throw new Error(resumeError?.message || "Imeshindikana kuwasha ufuatiliaji wa channel.");
          setActiveJob(resumed as ImportJob);
          setSummary("Channel iliyokwishascan imeanzishiwa ufuatiliaji tena. Archive iliyopo haitafutwa wala kuingizwa upya.");
        } else {
          const { data, error: insertError } = await supabase.from("hub_import_jobs").insert({
            created_by: sessionData.session.user.id,
            channel_url: canonicalChannelUrl,
            channel_username: username,
            category,
            status: "queued",
            batch_size: Math.max(5, Math.min(500, Number(batchSize) || 100)),
          }).select("*").single();
          if (insertError || !data) throw new Error(insertError?.message || "Imeshindwa kuanzisha background import.");
          setActiveJob(data as ImportJob);
          setSummary("Import ya archive imewekwa foleni. Ikimaliza, channel itafuatiliwa yenyewe kwa posts mpya.");
        }
      }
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

  return (
    <section className="hub-panel hub-telegram-import-panel">
      <div className="hub-section-title">
        <div><h2>Import & Fuatilia Telegram Channel</h2><p>Weka public channel link. Mfumo utaingiza archive iliyopo, kisha utaendelea kuangalia post mpya kila baada ya muda mfupi. Movie zilizopo hazifutwi wala kuondolewa Telegram; ETUZA HUB huhifadhi metadata na link pekee.</p></div>
      </div>
      {error && <div className="hub-alert error">{error}<button type="button" onClick={() => setError("")}>×</button></div>}
      {summary && <div className="hub-alert success">{summary}</div>}
      {progress && <div className="hub-alert success">{progress}</div>}
      {activeJob && <div className="hub-alert success">{activeJob.status === "running" && activeJob.completed_at ? "Channel inafuatiliwa" : "Background job: " + activeJob.status} · Posts {activeJob.scanned_count || 0} · Zilizotambuliwa {activeJob.recognized_count || 0} · Zilizoingizwa {activeJob.imported_count || 0} · Duplicate {activeJob.duplicate_count || 0} · Zilishindwa {activeJob.failed_count || 0} · AI {activeJob.ai_processed_count || 0}{activeJob.status === "running" && activeJob.completed_at ? " · Posts mpya zinafuatiliwa; zilizopo haziguswi." : ""}{activeJob.last_error ? " · " + activeJob.last_error : ""}</div>}

      <form className="hub-form" onSubmit={startBackgroundImport}>
        <label className="wide">Telegram public channel link
          <input type="url" value={channelUrl} onChange={e => { setChannelUrl(e.target.value); setOffsetId(0); setHasMore(false); setTotals(emptyTotals); setResults([]); }} placeholder="https://t.me/channelname" required />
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
          <button className="hub-button primary" type="submit" disabled={busy || !channelUrl.trim()}>
            {busy ? "Inaweka kazi..." : "＋ Anzisha background import ya movies"}
          </button>
          <button className="hub-button secondary" type="button" onClick={() => void runImport(undefined, false, true)} disabled={busy || !hasMore}>
            Endelea / Resume import yote
          </button>
          {busy && <button className="hub-button secondary" type="button" onClick={() => { stopRef.current = true; }}>Simamisha baada ya kundi hili</button>}
          <small>Hakuna kikomo cha jumla cha posts. Server huchakata makundi madogo, huhifadhi cursor na kuendelea hata ukurasa ukifungwa. Media hubaki Telegram; Supabase huhifadhi metadata na link pekee.</small>
        </div>
      </form>
      {(totals.pages > 0) && <div className="hub-alert success">Jumla mpaka sasa: {totals.imported} movie zimeingizwa · {totals.duplicates} duplicate · {totals.failed} zimeshindwa · {totals.aiProcessed} zimechambuliwa na AI.</div>}
      {results.length > 0 && <div className="hub-table-wrap"><table><thead><tr><th>Movie</th><th>Hali</th><th>AI</th><th>Cover</th></tr></thead><tbody>
        {results.map((item, index) => <tr key={item.id || item.title + index}><td>{item.title}</td><td>{item.status === "imported" ? "Imeingizwa" : item.status === "duplicate" ? "Ilikuwepo" : "Imeshindwa"}{item.errorMessage && <small style={{ display: "block", color: "#ff9a9a", maxWidth: 260, whiteSpace: "normal" }}>{item.errorCode ? item.errorCode + ": " : ""}{item.errorMessage}</small>}</td><td>{item.aiStatus === "cleaned" ? "Imesafishwa" : item.aiStatus === "review" ? "Kagua jina" : "Original"}{typeof item.aiConfidence === "number" ? " (" + Math.round(item.aiConfidence * 100) + "%)" : ""}</td><td>{item.coverFound ? "Imepatikana" : "Haipo"}{item.status === "imported" && item.id && <div style={{ minWidth: 210, marginTop: 6 }}><input type="url" value={item.coverLink || ""} placeholder="https://t.me/channel/123" onChange={e => setResults(current => current.map((row, i) => i === index ? { ...row, coverLink: e.target.value, coverError: "" } : row))} /><button type="button" className="hub-button secondary" disabled={item.coverSaving || !item.coverLink?.trim()} onClick={() => void saveTelegramCover(item, index)}>{item.coverSaving ? "Inahifadhi..." : "Weka Telegram cover"}</button>{item.coverError && <small style={{ color: "#ff9a9a" }}>{item.coverError}</small>}</div>}</td></tr>)}
      </tbody></table></div>}
    </section>
  );
}
