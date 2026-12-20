import { useCallback, useEffect, useMemo, useState } from "react";
import type { FormEvent } from "react";
import { supabase } from "./lib/supabase";
import "./ssh-manager.css";

type ManagedServer = {
  id: string;
  name: string;
  host: string;
  ssh_port: number;
  ssh_username: string;
  notes: string | null;
  bandwidth_quota_gb: number | null;
  traffic_month: string | null;
  traffic_used_bytes: number;
  last_tested_at: string | null;
  last_test_status: "ok" | "error" | null;
  last_test_error: string | null;
  host_fingerprint: string | null;
  created_at: string;
  updated_at: string;
};

type UserAccount = { username: string; uid: number; home: string; shell: string };
type ServerMetrics = {
  serverId: string;
  hostname: string;
  os: string;
  cpuCores: number;
  load: number[];
  ramTotalBytes: number;
  ramAvailableBytes: number;
  ramUsedBytes: number;
  diskTotalBytes: number;
  diskUsedBytes: number;
  diskAvailableBytes: number;
  diskPercent: number;
  uptimeSeconds: number;
  networkInterface: string;
  rxBytes: number;
  txBytes: number;
  networkTotalBytes: number;
  trafficMonth: string;
  trafficUsedBytes: number;
  trafficQuotaBytes: number | null;
  trafficRemainingBytes: number | null;
  trafficRemainingGb: number | null;
  quotaUsedPercent: number | null;
  userAccounts: UserAccount[];
  onlineUsers: string[];
  services: Record<string, string>;
  hostFingerprint: string;
  fingerprintPinned: boolean;
  sampledAt: string;
};

type ServerForm = {
  name: string;
  host: string;
  ssh_port: string;
  ssh_username: string;
  password: string;
  notes: string;
  bandwidth_quota_gb: string;
};

const emptyForm: ServerForm = {
  name: "",
  host: "",
  ssh_port: "22",
  ssh_username: "root",
  password: "",
  notes: "",
  bandwidth_quota_gb: "",
};

function formatBytes(value?: number | null) {
  if (!Number.isFinite(value) || Number(value) <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const amount = Number(value);
  const index = Math.min(Math.floor(Math.log(amount) / Math.log(1024)), units.length - 1);
  return (amount / Math.pow(1024, index)).toFixed(index >= 2 ? 2 : 1) + " " + units[index];
}

function percent(value: number) {
  return Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0));
}

function uptimeLabel(seconds: number) {
  const total = Math.max(0, Math.floor(seconds || 0));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  return [days ? days + "d" : "", hours ? hours + "h" : "", minutes + "m"].filter(Boolean).join(" ");
}

function dateLabel(value?: string | null) {
  if (!value) return "Haijapimwa";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString();
}

export default function SSHManager() {
  const [servers, setServers] = useState<ManagedServer[]>([]);
  const [metricsById, setMetricsById] = useState<Record<string, ServerMetrics>>({});
  const [selectedId, setSelectedId] = useState("");
  const [form, setForm] = useState<ServerForm>(emptyForm);
  const [editingId, setEditingId] = useState("");
  const [formOpen, setFormOpen] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [inspectingId, setInspectingId] = useState("");
  const [deletingId, setDeletingId] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const request = useCallback(async (method: "GET" | "POST", body?: Record<string, unknown>) => {
    if (!supabase) throw new Error("Supabase haijaunganishwa.");
    const { data, error: sessionError } = await supabase.auth.getSession();
    if (sessionError || !data.session) throw new Error("Session ya admin imeisha. Ingia tena.");
    const response = await fetch("/api/ssh-secret" + (method === "GET" ? "?scope=manager&action=list" : ""), {
      method,
      headers: {
        Authorization: "Bearer " + data.session.access_token,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify({ scope: "manager", ...body }) : undefined,
      signal: AbortSignal.timeout(method === "GET" ? 15000 : 55000),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || "SSH Manager service haipatikani.");
    return result;
  }, []);

  const loadServers = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const result = await request("GET");
      const rows = Array.isArray(result.servers) ? result.servers as ManagedServer[] : [];
      setServers(rows);
      setSelectedId((current) => rows.some((server) => server.id === current) ? current : rows[0]?.id || "");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Imeshindikana kusoma VPS.");
    } finally {
      setLoading(false);
    }
  }, [request]);

  useEffect(() => { void loadServers(); }, [loadServers]);

  const selectedServer = useMemo(
    () => servers.find((server) => server.id === selectedId) || null,
    [servers, selectedId]
  );
  const selectedMetrics = selectedServer ? metricsById[selectedServer.id] || null : null;
  const reachableCount = servers.filter((server) => server.last_test_status === "ok").length;
  const failedCount = servers.filter((server) => server.last_test_status === "error").length;

  function openNewServer() {
    setEditingId("");
    setForm({ ...emptyForm });
    setShowPassword(false);
    setFormOpen(true);
    setError("");
    setNotice("");
  }

  function openEditServer(server: ManagedServer) {
    setEditingId(server.id);
    setForm({
      name: server.name,
      host: server.host,
      ssh_port: String(server.ssh_port || 22),
      ssh_username: server.ssh_username,
      password: "",
      notes: server.notes || "",
      bandwidth_quota_gb: server.bandwidth_quota_gb == null ? "" : String(server.bandwidth_quota_gb),
    });
    setShowPassword(false);
    setFormOpen(true);
    setError("");
    setNotice("");
  }

  async function saveServer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const port = Number(form.ssh_port);
    const quota = form.bandwidth_quota_gb.trim() ? Number(form.bandwidth_quota_gb) : null;
    if (!form.name.trim() || !form.host.trim() || !form.ssh_username.trim()) {
      setError("Jaza jina la VPS, IP/hostname na SSH username.");
      return;
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      setError("SSH port lazima iwe kati ya 1 na 65535.");
      return;
    }
    if (!editingId && !form.password) {
      setError("Weka SSH password ya VPS mpya.");
      return;
    }
    if (quota !== null && (!Number.isFinite(quota) || quota < 0)) {
      setError("Kiwango cha data cha mwezi lazima kiwe namba chanya.");
      return;
    }

    setSaving(true);
    setError("");
    setNotice("");
    try {
      await request("POST", {
        action: "save",
        ...(editingId ? { id: editingId } : {}),
        name: form.name.trim(),
        host: form.host.trim(),
        ssh_port: port,
        ssh_username: form.ssh_username.trim(),
        password: form.password,
        notes: form.notes.trim(),
        bandwidth_quota_gb: quota == null ? "" : quota,
      });
      setFormOpen(false);
      setForm({ ...emptyForm });
      setEditingId("");
      setNotice(editingId ? "Taarifa za VPS zimesasishwa. Password ya zamani imebaki kama hukuingiza mpya." : "VPS imehifadhiwa salama. Bonyeza Connect / Scan kuanza kupata taarifa.");
      await loadServers();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Imeshindikana kuhifadhi VPS.");
    } finally {
      setSaving(false);
      setForm((current) => ({ ...current, password: "" }));
    }
  }

  async function inspectServer(server: ManagedServer) {
    setInspectingId(server.id);
    setSelectedId(server.id);
    setError("");
    setNotice("");
    try {
      const result = await request("POST", { action: "inspect", id: server.id });
      setMetricsById((current) => ({ ...current, [server.id]: result.metrics as ServerMetrics }));
      setNotice("SSH imeunganishwa. Taarifa za VPS zimesomwa na kuhifadhiwa.");
      await loadServers();
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : "SSH connection failed.";
      setError(server.name + ": " + message);
      await loadServers();
    } finally {
      setInspectingId("");
    }
  }

  async function deleteServer(server: ManagedServer) {
    if (!window.confirm("Una uhakika unataka kuondoa VPS " + server.name + "? Credentials zake zilizosimbwa pia zitafutwa.")) return;
    setDeletingId(server.id);
    setError("");
    setNotice("");
    try {
      await request("POST", { action: "delete", id: server.id });
      setMetricsById((current) => {
        const next = { ...current };
        delete next[server.id];
        return next;
      });
      setNotice("VPS imeondolewa kwenye SSH Manager.");
      await loadServers();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Imeshindikana kuondoa VPS.");
    } finally {
      setDeletingId("");
    }
  }

  return (
    <div className="ssh-manager-page">
      <div className="page-heading ssh-manager-heading">
        <div>
          <div className="eyebrow">SECURE VPS CONTROL</div>
          <h1>SSH Manager</h1>
          <p>Hifadhi VPS zako, jaribu SSH na angalia matumizi ya server, diski na watumiaji.</p>
        </div>
        <div className="ssh-manager-heading-actions">
          <button className="secondary-btn" onClick={() => void loadServers()} disabled={loading}>
            ↻ Refresh
          </button>
          <button className="primary-btn" onClick={openNewServer}>＋ Add VPS</button>
        </div>
      </div>

      {notice && <div className="alert success"><span>{notice}</span><button onClick={() => setNotice("")}>×</button></div>}
      {error && <div className="alert error"><span>{error}</span><button onClick={() => setError("")}>×</button></div>}

      <div className="ssh-manager-summary">
        <div className="ssh-summary-card"><span>VPS zilizohifadhiwa</span><strong>{servers.length}</strong><small>Managed servers</small></div>
        <div className="ssh-summary-card"><span>Zilizounganishwa</span><strong>{reachableCount}</strong><small>SSH test imefanikiwa</small></div>
        <div className="ssh-summary-card"><span>Zenye hitilafu</span><strong>{failedCount}</strong><small>Angalia connection status</small></div>
        <div className="ssh-summary-card"><span>SSH port default</span><strong>22</strong><small>Unaweza kubadilisha kila VPS</small></div>
      </div>

      {formOpen && (
        <section className="panel ssh-manager-form-panel">
          <div className="panel-head">
            <div><h2>{editingId ? "Badilisha VPS" : "Ongeza VPS mpya"}</h2><p>Password inasimbwa kwenye server kabla ya kuhifadhiwa.</p></div>
            <button className="secondary-btn small" type="button" onClick={() => setFormOpen(false)}>Funga</button>
          </div>
          <form className="ssh-manager-form" onSubmit={saveServer}>
            <label>Jina la VPS<input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Mfano: ETUZA VPS 01" maxLength={80} required /></label>
            <label>IP address / Hostname<input value={form.host} onChange={(e) => setForm({ ...form, host: e.target.value })} placeholder="Mfano: 203.0.113.10 au vps.example.com" autoCapitalize="none" required /></label>
            <label>SSH username<input value={form.ssh_username} onChange={(e) => setForm({ ...form, ssh_username: e.target.value })} placeholder="root" autoCapitalize="none" required /></label>
            <label>SSH port<input type="number" min="1" max="65535" value={form.ssh_port} onChange={(e) => setForm({ ...form, ssh_port: e.target.value })} required /></label>
            <label className="ssh-manager-password-field">SSH password
              <div className="ssh-manager-password-input">
                <input type={showPassword ? "text" : "password"} autoComplete="new-password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} placeholder={editingId ? "Acha wazi ili password ya zamani ibaki" : "Weka password ya VPS"} required={!editingId} />
                <button type="button" onClick={() => setShowPassword((value) => !value)}>{showPassword ? "Ficha" : "Onyesha"}</button>
              </div>
            </label>
            <label>Bandwidth quota ya mwezi (GB, hiari)<input type="number" min="0" step="0.1" value={form.bandwidth_quota_gb} onChange={(e) => setForm({ ...form, bandwidth_quota_gb: e.target.value })} placeholder="Mfano: 1000" /></label>
            <label className="ssh-manager-notes">Maelezo (hiari)<input value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} maxLength={500} placeholder="Provider, location au maelezo mengine" /></label>
            <div className="ssh-manager-form-note"><b>Usalama:</b> Password haitarudishwa kwenye browser baada ya kuhifadhiwa. Usitume password kwenye chat.</div>
            <div className="ssh-manager-form-actions">
              <button className="secondary-btn" type="button" onClick={() => setFormOpen(false)} disabled={saving}>Cancel</button>
              <button className="primary-btn" type="submit" disabled={saving}>{saving ? "Inahifadhi..." : editingId ? "Hifadhi mabadiliko" : "Hifadhi VPS"}</button>
            </div>
          </form>
        </section>
      )}

      <div className="ssh-manager-columns">
        <section className="panel ssh-server-list-panel">
          <div className="panel-head"><div><h2>VPS inventory</h2><p>Orodha ya server ulizohifadhi.</p></div></div>
          {loading ? <div className="table-empty">Inapakia VPS...</div> :
            servers.length === 0 ? <div className="table-empty"><b>Hakuna VPS bado</b><span>Ongeza IP, SSH username na password ili kuanza.</span><button className="primary-btn" onClick={openNewServer}>＋ Add first VPS</button></div> :
            <div className="ssh-server-list">
              {servers.map((server) => (
                <article className={selectedId === server.id ? "ssh-server-card selected" : "ssh-server-card"} key={server.id} onClick={() => setSelectedId(server.id)}>
                  <div className="ssh-server-card-top">
                    <div><b>{server.name}</b><span>{server.host}:{server.ssh_port}</span></div>
                    <span className={"ssh-status-pill " + (server.last_test_status === "ok" ? "ok" : server.last_test_status === "error" ? "error" : "unknown")}>
                      {server.last_test_status === "ok" ? "SSH OK" : server.last_test_status === "error" ? "Error" : "Not tested"}
                    </span>
                  </div>
                  <div className="ssh-server-card-meta"><span>User: {server.ssh_username}</span><span>{server.bandwidth_quota_gb == null ? "Quota haijawekwa" : server.bandwidth_quota_gb + " GB / mwezi"}</span></div>
                  <div className="ssh-server-card-actions">
                    <button className="primary-btn small" onClick={(e) => { e.stopPropagation(); void inspectServer(server); }} disabled={Boolean(inspectingId) || deletingId === server.id}>
                      {inspectingId === server.id ? "Inaunganisha..." : "Connect / Scan"}
                    </button>
                    <button className="secondary-btn small" onClick={(e) => { e.stopPropagation(); openEditServer(server); }} disabled={Boolean(inspectingId)}>Edit</button>
                    <button className="danger-btn small" onClick={(e) => { e.stopPropagation(); void deleteServer(server); }} disabled={Boolean(inspectingId) || deletingId === server.id}>
                      {deletingId === server.id ? "..." : "Delete"}
                    </button>
                  </div>
                  <small className="ssh-last-tested">Ukaguzi wa mwisho: {dateLabel(server.last_tested_at)}</small>
                  {server.last_test_error && <small className="ssh-last-error">{server.last_test_error}</small>}
                </article>
              ))}
            </div>
          }
        </section>

        <section className="panel ssh-metrics-panel">
          <div className="panel-head"><div><h2>VPS overview</h2><p>{selectedServer ? selectedServer.name + " · " + selectedServer.host : "Chagua VPS kisha bonyeza Connect / Scan."}</p></div></div>
          {!selectedServer ? <div className="table-empty"><b>Hakuna VPS iliyochaguliwa</b><span>Ongeza au chagua VPS kwenye orodha.</span></div> :
            !selectedMetrics ? <div className="ssh-empty-metrics"><div className="ssh-empty-icon">⌁</div><b>Hakuna live metrics bado</b><span>Unganisha VPS ili kusoma RAM, CPU, storage, network na Linux users.</span><button className="primary-btn" onClick={() => void inspectServer(selectedServer)} disabled={Boolean(inspectingId)}>{inspectingId === selectedServer.id ? "Inaunganisha..." : "Connect / Scan"}</button></div> :
            <>
              <div className="ssh-host-summary">
                <div><span>Hostname</span><b>{selectedMetrics.hostname}</b></div>
                <div><span>Operating system</span><b>{selectedMetrics.os}</b></div>
                <div><span>Uptime</span><b>{uptimeLabel(selectedMetrics.uptimeSeconds)}</b></div>
                <div><span>CPU cores / load</span><b>{selectedMetrics.cpuCores} · {selectedMetrics.load.map((value) => value.toFixed(2)).join(" / ")}</b></div>
              </div>
              <div className="ssh-metric-grid">
                <div className="ssh-metric-card">
                  <span>RAM iliyobaki</span><strong>{formatBytes(selectedMetrics.ramAvailableBytes)}</strong>
                  <small>{formatBytes(selectedMetrics.ramUsedBytes)} used / {formatBytes(selectedMetrics.ramTotalBytes)}</small>
                  <div className="ssh-meter"><i style={{ width: percent(selectedMetrics.ramTotalBytes ? selectedMetrics.ramUsedBytes / selectedMetrics.ramTotalBytes * 100 : 0) + "%" }} /></div>
                </div>
                <div className="ssh-metric-card">
                  <span>Diski iliyobaki</span><strong>{formatBytes(selectedMetrics.diskAvailableBytes)}</strong>
                  <small>{formatBytes(selectedMetrics.diskUsedBytes)} used / {formatBytes(selectedMetrics.diskTotalBytes)}</small>
                  <div className="ssh-meter"><i style={{ width: percent(selectedMetrics.diskPercent) + "%" }} /></div>
                </div>
                <div className="ssh-metric-card">
                  <span>Data iliyotumika mwezi huu*</span><strong>{formatBytes(selectedMetrics.trafficUsedBytes)}</strong>
                  <small>{selectedMetrics.trafficQuotaBytes == null ? "Weka bandwidth quota ili kuona iliyobaki." : "Quota: " + formatBytes(selectedMetrics.trafficQuotaBytes)}</small>
                  {selectedMetrics.trafficQuotaBytes != null && <div className="ssh-meter"><i style={{ width: percent(selectedMetrics.quotaUsedPercent || 0) + "%" }} /></div>}
                </div>
                <div className="ssh-metric-card">
                  <span>Data iliyobaki*</span><strong>{selectedMetrics.trafficRemainingBytes == null ? "—" : formatBytes(selectedMetrics.trafficRemainingBytes)}</strong>
                  <small>{selectedMetrics.networkInterface ? "Interface: " + selectedMetrics.networkInterface : "Network interface haijatambulika"}</small>
                </div>
              </div>
              <div className="ssh-network-row"><span>Download / RX: <b>{formatBytes(selectedMetrics.rxBytes)}</b></span><span>Upload / TX: <b>{formatBytes(selectedMetrics.txBytes)}</b></span></div>
              <div className="ssh-users-section">
                <div className="panel-head"><div><h3>Linux users ({selectedMetrics.userAccounts.length})</h3><p>Akaunti zenye shell ya kuingia kwenye VPS.</p></div></div>
                {selectedMetrics.userAccounts.length === 0 ? <div className="table-empty">Hakuna login users waliopatikana.</div> :
                  <div className="ssh-table-wrap"><table><thead><tr><th>Username</th><th>UID</th><th>Home</th><th>Shell</th></tr></thead><tbody>{selectedMetrics.userAccounts.map((account) => <tr key={account.username}><td><b>{account.username}</b></td><td>{account.uid}</td><td>{account.home}</td><td>{account.shell.split("/").pop()}</td></tr>)}</tbody></table></div>
                }
              </div>
              <div className="ssh-users-section">
                <div className="panel-head"><div><h3>Users online ({selectedMetrics.onlineUsers.length})</h3><p>Sessions zinazoonekana kwa amri ya who.</p></div></div>
                {selectedMetrics.onlineUsers.length === 0 ? <div className="table-empty">Hakuna user session inayoonekana kwa sasa.</div> :
                  <div className="ssh-online-list">{selectedMetrics.onlineUsers.map((line, index) => <code key={index}>{line}</code>)}</div>
                }
              </div>
              <div className="ssh-users-section">
                <div className="panel-head"><div><h3>Service status</h3><p>Huduma za kawaida zilizogunduliwa kwenye VPS.</p></div></div>
                <div className="ssh-service-list">
                  {Object.entries(selectedMetrics.services).map(([name, status]) => <span className={"ssh-service-pill " + (status === "active" ? "active" : "inactive")} key={name}>{name}: {status}</span>)}
                  {!Object.keys(selectedMetrics.services).length && <small>systemd haikupatikana au hakuna service kwenye orodha.</small>}
                </div>
              </div>
              <div className="ssh-fingerprint"><b>SSH host key:</b> {selectedMetrics.hostFingerprint} · {selectedMetrics.fingerprintPinned ? "Imethibitishwa awali" : "Imehifadhiwa kwa mara ya kwanza (TOFU)"}</div>
              <div className="ssh-metrics-footnote">* Kiasi cha data ni makadirio ya traffic iliyokusanywa wakati paneli inapima VPS. Huenda kisilingane na mita ya bili ya provider, hasa kama paneli haijafunguliwa muda mrefu. Vipimo vya diski/RAM ni hali ya sasa.</div>
              <div className="ssh-metrics-footer"><span>Vipimo vilisomwa: {dateLabel(selectedMetrics.sampledAt)}</span><button className="secondary-btn small" onClick={() => void inspectServer(selectedServer)} disabled={Boolean(inspectingId)}>{inspectingId === selectedServer.id ? "Inasoma..." : "↻ Pima tena"}</button></div>
            </>
          }
        </section>
      </div>
    </div>
  );
}
