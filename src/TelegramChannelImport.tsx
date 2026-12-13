import { useRef, useState } from "react";
import type { FormEvent } from "react";
import { supabase } from "./lib/supabase";

type Props = { onImported: () => Promise<void> | void };
type ImportResult = { id?: string; title: string; status: string; coverFound?: boolean; coverLink?: string; coverSaving?: boolean; coverError?: string; errorCode?: string | null; errorMessage?: string; aiStatus?: string; aiConfidence?: number | null };
type Totals = { pages: number; scanned: number; videos: number; imported: number; duplicates: number; failed: number; aiProcessed: number };

const emptyTotals: Totals = { pages: 0, scanned: 0, videos: 0, imported: 0, duplicates: 0, failed: 0, aiProcessed: 0 };

export default function TelegramChannelImport({ onImported }: Props) {
  const [channelUrl, setChannelUrl] = useState("");
  const [category, setCategory] = useState<"movie" | "tv_series" | "anime">("movie");
  const [batchSize, setBatchSize] = useState("300");

  const [offsetId, setOffsetId] = useState(0);
  const [busy, setBusy] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [summary, setSummary] = useState("");
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");
  const [totals, setTotals] = useState<Totals>(emptyTotals);
  const [results, setResults] = useState<ImportResult[]>([]);
  const stopRef = useRef(false);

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
        <div><h2>Import Telegram Channel nzima</h2><p>Weka public channel link. Bonyeza mara moja kuingiza video posts zote hadi mwisho wa channel. Mfumo hutumia ETUZA AI kusafisha majina kwa Kiingereza, kutambua miaka na sehemu za franchise; cover APIs hutumika kama fallback. Media yenyewe itabaki Telegram.</p></div>
      </div>
      {error && <div className="hub-alert error">{error}<button type="button" onClick={() => setError("")}>×</button></div>}
      {summary && <div className="hub-alert success">{summary}</div>}
      {progress && <div className="hub-alert success">{progress}</div>}
      <form className="hub-form" onSubmit={event => void runImport(event, true, true)}>
        <label className="wide">Telegram public channel link
          <input type="url" value={channelUrl} onChange={e => { setChannelUrl(e.target.value); setOffsetId(0); setHasMore(false); setTotals(emptyTotals); setResults([]); }} placeholder="https://t.me/channelname" required />
        </label>
        <label>Aina ya maudhui
          <select value={category} onChange={e => setCategory(e.target.value as typeof category)}>
            <option value="movie">Movie</option><option value="tv_series">TV Series / Tamthilia</option><option value="anime">Anime</option>
          </select>
        </label>
        <label>Posts kwa kila kundi
          <select value={batchSize} onChange={e => setBatchSize(e.target.value)}>
            <option value="50">50 posts</option><option value="100">100 posts</option><option value="200">200 posts</option><option value="300">300 posts</option>
          </select>
        </label>
        <div className="hub-form-actions">
          <button className="hub-button primary" type="submit" disabled={busy || !channelUrl.trim()}>
            {busy ? "Inaingiza channel yote..." : "＋ Import movie zote za channel"}
          </button>
          <button className="hub-button secondary" type="button" onClick={() => void runImport(undefined, false, true)} disabled={busy || !hasMore}>
            Endelea / Resume import yote
          </button>
          {busy && <button className="hub-button secondary" type="button" onClick={() => { stopRef.current = true; }}>Simamisha baada ya kundi hili</button>}
          <small>Hakuna kikomo cha jumla cha movie 50. 300 ni ukubwa wa kundi moja (API inasoma vipande vidogo vya usalama vya hadi posts 5); mfumo utaendelea kurasa zote mpaka mwisho. Ukikatika, bonyeza Resume. Public channel pekee; video hazipakuliwi wala kuhifadhiwa Supabase.</small>
        </div>
      </form>
      {(totals.pages > 0) && <div className="hub-alert success">Jumla mpaka sasa: {totals.imported} movie zimeingizwa · {totals.duplicates} duplicate · {totals.failed} zimeshindwa · {totals.aiProcessed} zimechambuliwa na AI.</div>}
      {results.length > 0 && <div className="hub-table-wrap"><table><thead><tr><th>Movie</th><th>Hali</th><th>AI</th><th>Cover</th></tr></thead><tbody>
        {results.map((item, index) => <tr key={item.id || item.title + index}><td>{item.title}</td><td>{item.status === "imported" ? "Imeingizwa" : item.status === "duplicate" ? "Ilikuwepo" : "Imeshindwa"}{item.errorMessage && <small style={{ display: "block", color: "#ff9a9a", maxWidth: 260, whiteSpace: "normal" }}>{item.errorCode ? item.errorCode + ": " : ""}{item.errorMessage}</small>}</td><td>{item.aiStatus === "cleaned" ? "Imesafishwa" : item.aiStatus === "review" ? "Kagua jina" : "Original"}{typeof item.aiConfidence === "number" ? " (" + Math.round(item.aiConfidence * 100) + "%)" : ""}</td><td>{item.coverFound ? "Imepatikana" : "Haipo"}{item.status === "imported" && item.id && <div style={{ minWidth: 210, marginTop: 6 }}><input type="url" value={item.coverLink || ""} placeholder="https://t.me/channel/123" onChange={e => setResults(current => current.map((row, i) => i === index ? { ...row, coverLink: e.target.value, coverError: "" } : row))} /><button type="button" className="hub-button secondary" disabled={item.coverSaving || !item.coverLink?.trim()} onClick={() => void saveTelegramCover(item, index)}>{item.coverSaving ? "Inahifadhi..." : "Weka Telegram cover"}</button>{item.coverError && <small style={{ color: "#ff9a9a" }}>{item.coverError}</small>}</div>}</td></tr>)}
      </tbody></table></div>}
    </section>
  );
}
