import { useState } from "react";
import type { FormEvent } from "react";
import { supabase } from "./lib/supabase";

type Props = { onImported: () => Promise<void> | void };

export default function TelegramChannelImport({ onImported }: Props) {
  const [channelUrl, setChannelUrl] = useState("");
  const [category, setCategory] = useState<"movie" | "tv_series" | "anime">("movie");
  const [batchSize, setBatchSize] = useState("20");
  const [offsetId, setOffsetId] = useState(0);
  const [busy, setBusy] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [summary, setSummary] = useState("");
  const [error, setError] = useState("");
  const [results, setResults] = useState<Array<{title:string;status:string;coverFound?:boolean;aiStatus?:string;aiConfidence?:number|null}>>([]);

  async function runImport(event?: FormEvent<HTMLFormElement>, fromBeginning = false) {
    event?.preventDefault();
    if (!supabase || !channelUrl.trim()) return;
    setBusy(true); setError(""); setSummary("");
    try {
      const { data, error: sessionError } = await supabase.auth.getSession();
      if (sessionError || !data.session) throw new Error("Ingia tena kwenye Admin Panel.");
      const response = await fetch("/api/telegram-channel-import", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + data.session.access_token },
        body: JSON.stringify({ channelUrl: channelUrl.trim(), category, limit: Number(batchSize), offsetId: fromBeginning ? 0 : offsetId }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || "Bulk import haikufanikiwa.");
      setOffsetId(Number(result.nextOffsetId) || 0);
      setHasMore(Boolean(result.hasMore));
      setResults(Array.isArray(result.results) ? result.results : []);
      const aiMessage = result.aiEnhanced
        ? " · ETUZA AI imesafisha majina na metadata"
        : " · AI haikutumika (metadata ya chanzo imehifadhiwa)";
      const aiWarning = result.aiWarning && result.aiWarning !== "AI_DISABLED" ? " · Tahadhari ya AI: " + result.aiWarning : "";
      setSummary("Posts zilizokaguliwa: " + result.scanned + " · Video zilizopatikana: " + result.videosFound + " · Zilizoingizwa: " + result.imported + " · Zilizokuwepo: " + result.duplicates + " · Zilizoshindwa: " + result.failed + aiMessage + aiWarning + ". Video hazijahifadhiwa Supabase; ni link na taarifa tu.");
      await onImported();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Imeshindikana ku-import channel.");
    } finally { setBusy(false); }
  }

  return (
    <section className="hub-panel hub-telegram-import-panel">
      <div className="hub-section-title">
        <div><h2>Import Telegram Channel nzima</h2><p>Weka public channel link. Mfumo utatafuta video posts na kuingiza movie metadata pamoja na link ya kila post. Media yenyewe itabaki Telegram.</p></div>
      </div>
      {error && <div className="hub-alert error">{error}<button type="button" onClick={() => setError("")}>×</button></div>}
      {summary && <div className="hub-alert success">{summary}</div>}
      <form className="hub-form" onSubmit={event => void runImport(event, true)}>
        <label className="wide">Telegram public channel link
          <input type="url" value={channelUrl} onChange={e => { setChannelUrl(e.target.value); setOffsetId(0); setHasMore(false); }} placeholder="https://t.me/channelname" required />
        </label>
        <label>Aina ya maudhui
          <select value={category} onChange={e => setCategory(e.target.value as typeof category)}>
            <option value="movie">Movie</option><option value="tv_series">TV Series / Tamthilia</option><option value="anime">Anime</option>
          </select>
        </label>
        <label>Posts kwa kila kundi
          <select value={batchSize} onChange={e => setBatchSize(e.target.value)}>
            <option value="10">10 posts</option><option value="20">20 posts</option><option value="30">30 posts</option><option value="50">50 posts</option>
          </select>
        </label>
        <div className="hub-form-actions">
          <button className="hub-button primary" type="submit" disabled={busy || !channelUrl.trim()}>
            {busy ? "Inachunguza channel..." : "＋ Anza / Anza upya import ya channel"}
          </button>
          <button className="hub-button secondary" type="button" onClick={() => void runImport()} disabled={busy || !hasMore}>
            {busy ? "Inasoma..." : "Ingiza posts zinazofuata"}
          </button>
          <small>Public channel pekee. Mfumo huingiza video posts tu, haufanyi download ya video. Rudia “posts zinazofuata” hadi channel yote ikaguliwe.</small>
        </div>
      </form>
      {results.length > 0 && <div className="hub-table-wrap"><table><thead><tr><th>Movie</th><th>Hali</th><th>AI</th><th>Cover</th></tr></thead><tbody>
        {results.map((item, index) => <tr key={item.title + index}><td>{item.title}</td><td>{item.status === "imported" ? "Imeingizwa" : item.status === "duplicate" ? "Ilikuwepo" : "Imeshindwa"}</td><td>{item.aiStatus === "cleaned" ? "Imesafishwa" : item.aiStatus === "review" ? "Kagua jina" : "Original"}{typeof item.aiConfidence === "number" ? " (" + Math.round(item.aiConfidence * 100) + "%)" : ""}</td><td>{item.coverFound ? "Imepatikana" : "Haipo"}</td></tr>)}
      </tbody></table></div>}
    </section>
  );
}
