import { useCallback, useEffect, useMemo, useState } from "react";
import type { FormEvent } from "react";
import { supabase } from "./lib/supabase";
import "./hub.css";

type HubContent = {
  id: string;
  title: string;
  description: string;
  content_type: "movie" | "file";
  cover_url: string | null;
  media_url: string | null;
  download_url: string | null;
  media_path: string | null;
  file_name: string | null;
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
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [contentType, setContentType] = useState<"movie" | "file">("movie");
  const [mediaUrl, setMediaUrl] = useState("");
  const [downloadUrl, setDownloadUrl] = useState("");
  const [coverFile, setCoverFile] = useState<File | null>(null);
  const [mediaFile, setMediaFile] = useState<File | null>(null);
  const [duration, setDuration] = useState("604800");
  const [customDays, setCustomDays] = useState("7");
  const [deviceLimit, setDeviceLimit] = useState("1");
  const [newCode, setNewCode] = useState("");

  const refresh = useCallback(async () => {
    if (!supabase) return;
    setLoading(true);
    const [contentResult, codeResult, deviceResult] = await Promise.all([
      supabase.from("hub_content").select("id,title,description,content_type,cover_url,media_url,download_url,media_path,file_name,is_published,created_at").order("created_at", { ascending: false }),
      supabase.from("hub_access_codes").select("id,duration_seconds,device_limit,redeem_by,revoked_at,created_at").order("created_at", { ascending: false }).limit(100),
      supabase.from("hub_device_access").select("id,access_code_id,device_id,device_label,activated_at,expires_at,last_seen_at,revoked_at").order("last_seen_at", { ascending: false }).limit(200),
    ]);
    const firstError = contentResult.error || codeResult.error || deviceResult.error;
    if (firstError) setError("Imeshindikana kupakia data za HUB: " + firstError.message);
    else setError("");
    setItems((contentResult.data || []) as HubContent[]);
    setCodes((codeResult.data || []) as HubCode[]);
    setDevices((deviceResult.data || []) as HubDevice[]);
    setLoading(false);
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);

  const activeDevices = useMemo(() => devices.filter(d => !d.revoked_at && new Date(d.expires_at).getTime() > Date.now()), [devices]);

  async function addContent(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!supabase) return;
    if (!title.trim()) { setError("Weka jina la maudhui."); return; }
    if (!mediaFile && !mediaUrl.trim()) { setError("Pakia file au weka link ya Telegram/stream."); return; }
    setSaving(true); setError(""); setNotice("");
    let coverUrl: string | null = null;
    let mediaPath: string | null = null;
    try {
      if (coverFile) {
        const path = "covers/" + crypto.randomUUID() + "-" + coverFile.name.replace(/[^a-zA-Z0-9._-]/g, "_");
        const { error: uploadError } = await supabase.storage.from("hub-covers").upload(path, coverFile, { contentType: coverFile.type || "image/jpeg", upsert: false });
        if (uploadError) throw uploadError;
        coverUrl = supabase.storage.from("hub-covers").getPublicUrl(path).data.publicUrl;
      }
      if (mediaFile) {
        const path = "media/" + crypto.randomUUID() + "-" + mediaFile.name.replace(/[^a-zA-Z0-9._-]/g, "_");
        const { error: uploadError } = await supabase.storage.from("hub-media").upload(path, mediaFile, { contentType: mediaFile.type || "application/octet-stream", upsert: false });
        if (uploadError) throw uploadError;
        mediaPath = path;
      }
      const { error: insertError } = await supabase.from("hub_content").insert({
        title: title.trim(),
        description: description.trim(),
        content_type: contentType,
        cover_url: coverUrl,
        media_url: mediaUrl.trim() || null,
        download_url: downloadUrl.trim() || null,
        media_path: mediaPath,
        mime_type: mediaFile?.type || null,
        file_name: mediaFile?.name || null,
        is_published: true,
        created_by: userId,
      });
      if (insertError) throw insertError;
      setTitle(""); setDescription(""); setMediaUrl(""); setDownloadUrl("");
      setCoverFile(null); setMediaFile(null);
      const coverInput = document.getElementById("hub-cover-file") as HTMLInputElement | null;
      const mediaInput = document.getElementById("hub-media-file") as HTMLInputElement | null;
      if (coverInput) coverInput.value = "";
      if (mediaInput) mediaInput.value = "";
      setNotice("Maudhui yameongezwa kwenye ETUZA HUB.");
      await refresh();
    } catch (e) {
      setError("Imeshindikana kuhifadhi maudhui: " + (e instanceof Error ? e.message : "Unknown error"));
    } finally { setSaving(false); }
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
        <button className="hub-button secondary" onClick={() => void refresh()} disabled={loading}>↻ Refresh</button>
      </div>
      {notice && <div className="hub-alert success">{notice}<button onClick={() => setNotice("")}>×</button></div>}
      {error && <div className="hub-alert error">{error}<button onClick={() => setError("")}>×</button></div>}

      <div className="hub-stats">
        <div><span>Maudhui yote</span><b>{items.length}</b></div>
        <div><span>Yaliyochapishwa</span><b>{items.filter(i => i.is_published).length}</b></div>
        <div><span>Access codes</span><b>{codes.length}</b></div>
        <div><span>Vifaa vyenye access hai</span><b>{activeDevices.length}</b></div>
      </div>

      <section className="hub-panel">
        <div className="hub-section-title"><div><h2>Ongeza movie au file</h2><p>Unaweza kupakia file au kutumia link ya Telegram/external host.</p></div></div>
        <form className="hub-form" onSubmit={addContent}>
          <label>Jina la maudhui<input value={title} onChange={e => setTitle(e.target.value)} placeholder="Mfano: Movie title au App name" required /></label>
          <label>Aina<select value={contentType} onChange={e => setContentType(e.target.value as "movie" | "file")}><option value="movie">Movie / Video</option><option value="file">File (APK, ZIP, RAR, PDF, EXE...)</option></select></label>
          <label className="wide">Maelezo<textarea value={description} onChange={e => setDescription(e.target.value)} placeholder="Maelezo mafupi ya maudhui..." rows={3} /></label>
          <label>Cover image<input id="hub-cover-file" type="file" accept="image/*" onChange={e => setCoverFile(e.target.files?.[0] || null)} /></label>
          <label>Upload movie/file<input id="hub-media-file" type="file" onChange={e => setMediaFile(e.target.files?.[0] || null)} /><small>Faili kubwa zinaweza kuwa na kikomo kulingana na mpango wa Storage. Kwa kubwa tumia link ya host.</small></label>
          <label className="wide">Telegram / external media URL<input type="url" value={mediaUrl} onChange={e => setMediaUrl(e.target.value)} placeholder="https://t.me/... au direct media URL" /></label>
          <label className="wide">Download URL (hiari)<input type="url" value={downloadUrl} onChange={e => setDownloadUrl(e.target.value)} placeholder="https://..." /></label>
          <div className="hub-form-actions"><button className="hub-button primary" type="submit" disabled={saving}>{saving ? "Inahifadhi..." : "＋ Hifadhi maudhui"}</button></div>
        </form>
      </section>

      <section className="hub-panel">
        <div className="hub-section-title"><div><h2>Maudhui yaliyopo</h2><p>Admin pekee anaweza kuongeza, kuficha, au kufuta maudhui.</p></div><span className="hub-count">{items.length} items</span></div>
        {loading ? <div className="hub-empty">Inapakia...</div> : items.length === 0 ? <div className="hub-empty">Bado hakuna movie au file. Ongeza maudhui hapo juu.</div> : <div className="hub-content-grid">
          {items.map(item => <article className="hub-content-card" key={item.id}>
            {item.cover_url ? <img src={item.cover_url} alt="" /> : <div className="hub-cover-placeholder">ETUZA HUB</div>}
            <div className="hub-card-body"><span className="hub-type">{item.content_type === "movie" ? "MOVIE / VIDEO" : "FILE"}</span><h3>{item.title}</h3><p>{item.description || "Hakuna maelezo."}</p><small>{item.media_path ? item.file_name || "Uploaded media" : item.media_url ? "External / Telegram link" : "No media link"}</small>
              <div className="hub-card-actions"><button className="hub-button secondary" onClick={() => void togglePublished(item)}>{item.is_published ? "Ficha" : "Chapisha"}</button><button className="hub-button danger" onClick={() => void deleteContent(item)} disabled={saving}>Futa</button></div>
            </div>
          </article>)}
        </div>}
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
