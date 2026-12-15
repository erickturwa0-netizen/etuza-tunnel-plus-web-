import { useState } from "react";
import type { FormEvent } from "react";
import { supabase } from "./lib/supabase";
import { executeHubDomAction, getHubDomSnapshot, type HubDomAction } from "./lib/etuza-hub-dom";

type AgentResult = { reply?: string; actions?: HubDomAction[]; error?: string };

export default function HubAiAgent() {
  const [prompt, setPrompt] = useState("");
  const [imageUrl, setImageUrl] = useState("");
  const [reply, setReply] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function ask(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!supabase || !prompt.trim()) return;
    setBusy(true);
    setError("");
    setReply("");
    try {
      const { data, error: sessionError } = await supabase.auth.getSession();
      if (sessionError || !data.session?.access_token) throw new Error("Ingia tena kwenye Admin Panel.");
      const response = await fetch("/api/ai-chat", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + data.session.access_token,
        },
        body: JSON.stringify({
          mode: "agent",
          prompt: prompt.trim(),
          image_url: imageUrl.trim() || undefined,
          dom_snapshot: getHubDomSnapshot(),
        }),
      });
      const result = await response.json() as AgentResult;
      if (!response.ok) throw new Error(result.error || "ETUZA AI Agent haijajibu.");
      for (const action of result.actions || []) executeHubDomAction(action);
      setReply(result.reply || "Hakuna jibu lililorudishwa.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Ombi la AI limeshindwa.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="hub-panel" data-etuza-ai-agent>
      <div className="hub-section-title">
        <div>
          <h2>ETUZA AI Agent</h2>
          <p>Chambua katalogi, soma poster/picha, na elekeza sehemu za HUB Admin kwa amri salama.</p>
        </div>
        <span className="hub-status active">LangGraph</span>
      </div>
      <form className="hub-form" onSubmit={ask}>
        <label className="wide">Unataka ETUZA AI ifanye nini?
          <textarea value={prompt} onChange={(event) => setPrompt(event.target.value)} rows={3} maxLength={4000}
            placeholder="Mfano: Tafuta movie inayoitwa Extraction, au tambua jina na mwaka kwenye poster hii." required />
        </label>
        <label className="wide">Picha / poster URL (hiari, lazima iwe HTTPS)
          <input type="url" value={imageUrl} onChange={(event) => setImageUrl(event.target.value)}
            placeholder="https://example.com/poster.jpg" />
        </label>
        <div className="hub-form-actions">
          <button className="hub-button primary" type="submit" disabled={busy || !prompt.trim()}>
            {busy ? "ETUZA AI inachambua..." : "Uliza ETUZA AI"}
          </button>
          <small>AI inaweza kutafuta maudhui na ku-focus/ku-scroll sehemu zilizoidhinishwa. Haiwezi kufuta au kubadilisha rekodi.</small>
        </div>
      </form>
      {error && <div className="hub-alert error">{error}</div>}
      {reply && <div className="hub-alert success" style={{ whiteSpace: "pre-wrap" }}>{reply}</div>}
    </section>
  );
}
