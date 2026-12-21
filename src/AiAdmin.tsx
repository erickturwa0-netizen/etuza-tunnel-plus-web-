import { useCallback, useEffect, useMemo, useState } from "react";
import type { FormEvent } from "react";
import type { User } from "@supabase/supabase-js";
import { supabase } from "./lib/supabase";
import "./ai.css";

type AiSettings = {
  id: number;
  enabled: boolean;
  provider: string;
  base_url: string;
  default_model: string;
  enabled_models: string[];
  updated_at: string;
};
type UsageLog = {
  id: number;
  model: string;
  provider: string;
  status: "success" | "error";
  latency_ms: number | null;
  prompt_chars: number;
  response_chars: number;
  error_code: string | null;
  created_at: string;
};
const MODELS = [
  "etuza-auto",
  "gen-ai",
  "google/gemma-4-26b-a4b-it",
  "nvidia/nemotron-3.5-super-vl",
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
  "openrouter",
  "meta/muse-ember-1.1",
  "nvidia/nemotron-3.5-lightning",
  "nvidia/nemotron-3-ultra-550b-a55b",
];
const DEFAULT_SETTINGS: AiSettings = {
  id: 1,
  enabled: true,
  provider: "viscodev",
  base_url: "https://viscodev.x10.mx/F-v4/",
  default_model: "etuza-auto",
  enabled_models: MODELS,
  updated_at: "",
};
function modelLabel(model: string) {
  return model === "etuza-auto" ? "ETUZA Auto — smart routing + fallback" : model;
}
function prettyDate(value: string) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString();
}
export default function AiAdmin({ user }: { user: User }) {
  const [settings, setSettings] = useState<AiSettings>(DEFAULT_SETTINGS);
  const [logs, setLogs] = useState<UsageLog[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [testReply, setTestReply] = useState("");
  const successCount = useMemo(() => logs.filter((row) => row.status === "success").length, [logs]);
  const errorCount = useMemo(() => logs.filter((row) => row.status === "error").length, [logs]);

  const load = useCallback(async () => {
    if (!supabase) return;
    setLoading(true);
    setError("");
    const [settingsResult, logsResult] = await Promise.all([
      supabase.from("ai_settings").select("id,enabled,provider,base_url,default_model,enabled_models,updated_at").eq("id", 1).maybeSingle(),
      supabase.from("ai_usage_logs").select("id,model,provider,status,latency_ms,prompt_chars,response_chars,error_code,created_at").order("created_at", { ascending: false }).limit(30),
    ]);
    if (settingsResult.error) setError("Imeshindikana kusoma mipangilio: " + settingsResult.error.message);
    else if (settingsResult.data) setSettings({ ...DEFAULT_SETTINGS, ...settingsResult.data, enabled_models: Array.isArray(settingsResult.data.enabled_models) ? settingsResult.data.enabled_models : MODELS });
    if (logsResult.error) setError((current) => current || "Imeshindikana kusoma matumizi: " + logsResult.error.message);
    else setLogs((logsResult.data || []) as UsageLog[]);
    setLoading(false);
  }, []);

  useEffect(() => { void load(); }, [load]);

  function toggleModel(model: string, enabled: boolean) {
    setSettings((current) => {
      const next = enabled
        ? Array.from(new Set([...current.enabled_models, model]))
        : current.enabled_models.filter((item) => item !== model);
      return {
        ...current,
        enabled_models: next,
        default_model: next.includes(current.default_model) ? current.default_model : (next[0] || ""),
      };
    });
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!supabase) return;
    if (!settings.enabled_models.length) {
      setError("Washa angalau modeli moja.");
      return;
    }
    if (settings.enabled_models.every((model) => model === "etuza-auto")) {
      setError("Washa angalau modeli moja ya primary provider ili ETUZA Auto iwe na fallback.");
      return;
    }
    if (!settings.enabled_models.includes(settings.default_model)) {
      setError("Modeli ya msingi lazima iwe imewashwa.");
      return;
    }
    setSaving(true);
    setError("");
    setMessage("");
    const { error: saveError } = await supabase.from("ai_settings").update({
      enabled: settings.enabled,
      provider: settings.provider.trim(),
      base_url: settings.base_url.trim(),
      default_model: settings.default_model,
      enabled_models: settings.enabled_models,
      updated_by: user.id,
      updated_at: new Date().toISOString(),
    }).eq("id", 1);
    if (saveError) setError("Kuhifadhi kumeshindikana: " + saveError.message);
    else setMessage("Mipangilio ya ETUZA AI imehifadhiwa.");
    setSaving(false);
    await load();
  }

  async function testApi() {
    if (!supabase) return;
    setTesting(true);
    setError("");
    setMessage("");
    setTestReply("");
    try {
      const { data } = await supabase.auth.getSession();
      const token = data.session?.access_token;
      if (!token) throw new Error("Tafadhali ingia tena kwenye dashboard.");
      const response = await fetch("/api/ai-chat", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
        body: JSON.stringify({ text: "Jibu kwa kifupi: ETUZA AI API iko tayari?", model: settings.default_model }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "API test failed");
      setTestReply(String(result.reply || "API imerudisha jibu tupu."));
      setMessage("API imejibu kwa mafanikio.");
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "API test imeshindikana.");
    } finally {
      setTesting(false);
    }
  }

  return (
    <div className="ai-admin">
      <div className="page-heading">
        <div><div className="eyebrow">AI CONTROL CENTER</div><h1>ETUZA AI</h1><p>Simamia API, modeli na matumizi ya app ya ETUZA AI.</p></div>
        <button className="secondary-btn" onClick={() => void load()} disabled={loading}>↻ Refresh</button>
      </div>
      {message && <div className="ai-notice success">{message}</div>}
      {error && <div className="ai-notice error">{error}</div>}
      <div className="ai-stats">
        <div className="ai-stat"><span>API status</span><b className={settings.enabled ? "ai-live" : "ai-off"}>{settings.enabled ? "Enabled" : "Disabled"}</b></div>
        <div className="ai-stat"><span>Enabled models</span><b>{settings.enabled_models.length}</b></div>
        <div className="ai-stat"><span>Successful calls</span><b>{successCount}</b></div>
        <div className="ai-stat"><span>Failed calls</span><b>{errorCount}</b></div>
      </div>
      <form className="panel ai-config" onSubmit={save}>
        <div className="ai-panel-title"><div><div className="eyebrow">SERVER CONFIGURATION</div><h2>AI API settings</h2><p>API endpoint inahifadhiwa server-side na app inaomba majibu kupitia website hii.</p></div><label className="ai-switch"><input type="checkbox" checked={settings.enabled} onChange={(e) => setSettings({ ...settings, enabled: e.target.checked })}/><span>{settings.enabled ? "API ON" : "API OFF"}</span></label></div>
        <div className="ai-fields">
          <label>Provider<input value={settings.provider} onChange={(e) => setSettings({ ...settings, provider: e.target.value })} required /></label>
          <label className="ai-wide">API base URL<input type="url" value={settings.base_url} onChange={(e) => setSettings({ ...settings, base_url: e.target.value })} placeholder="https://..." required /></label>
          <label className="ai-wide">Default model<select value={settings.default_model} onChange={(e) => setSettings({ ...settings, default_model: e.target.value })} disabled={!settings.enabled_models.length}>{settings.enabled_models.map((model) => <option key={model} value={model}>{modelLabel(model)}</option>)}</select></label>
        </div>
        <div className="ai-model-heading"><div><h3>Modeli zinazopatikana</h3><p>Washa modeli ambazo watumiaji wa app wataruhusiwa kuchagua.</p></div><span>{settings.enabled_models.length}/{MODELS.length} ON</span></div>
        <div className="ai-model-list">
          {MODELS.map((model) => <label className="ai-model-row" key={model}><span>{modelLabel(model)}</span><input type="checkbox" checked={settings.enabled_models.includes(model)} onChange={(e) => toggleModel(model, e.target.checked)} /></label>)}
        </div>
        <div className="ai-actions"><button type="submit" className="primary-btn" disabled={saving}>{saving ? "Saving…" : "Save AI settings"}</button><button type="button" className="secondary-btn" onClick={() => void testApi()} disabled={testing || !settings.enabled}>{testing ? "Testing…" : "Test API"}</button></div>
        {testReply && <div className="ai-test-reply"><b>Jibu la API</b><p>{testReply}</p></div>}
        <small className="ai-security">ETUZA Auto hutuma mazungumzo ya kawaida, uandishi na tafsiri kwa AimiChat; coding, research, tools, data na kazi nzito hutumia provider iliyopo. Provider ikishindwa, nyingine hujaribiwa mara moja. Ili kuwasha AimiChat, weka AIMICHAT_API_KEY kama server-only Secret kwenye Vercel. Usiweke API key ndani ya APK au browser.</small>
      </form>
      <section className="panel ai-usage">
        <div className="ai-panel-title"><div><div className="eyebrow">REQUEST MONITOR</div><h2>AI usage logs</h2><p>Maombi 30 ya mwisho kutoka ETUZA AI.</p></div><span className="ai-log-count">{logs.length} records</span></div>
        {loading ? <div className="ai-empty">Inapakia taarifa…</div> : logs.length === 0 ? <div className="ai-empty">Bado hakuna maombi ya AI yaliyorekodiwa.</div> : <div className="ai-log-list">{logs.map((log) => <div className="ai-log-row" key={log.id}><div className="ai-log-state"><i className={log.status === "success" ? "ok" : "bad"} />{log.status}</div><div className="ai-log-main"><b>{log.model}</b><span>{prettyDate(log.created_at)} · {log.latency_ms == null ? "—" : log.latency_ms + " ms"}</span></div><div className="ai-log-meta"><span>{log.prompt_chars} in / {log.response_chars} out chars</span>{log.error_code && <small>{log.error_code}</small>}</div></div>)}</div>}
      </section>
    </div>
  );
}
