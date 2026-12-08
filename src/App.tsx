import { useCallback, useEffect, useMemo, useState } from "react";
import type { FormEvent } from "react";
import type { Session, User } from "@supabase/supabase-js";
import { isSupabaseConfigured, supabase } from "./lib/supabase";

type View = "overview" | "servers" | "sessions";
type Profile = {
  id: string;
  name: string;
  tunnel_type: string;
  host: string;
  port: number;
  ssh_port: number;
  domain: string | null;
  public_key: string | null;
  dns_transport: string;
  dns_resolver: string;
  ssh_username: string | null;
  authoritative_mode: boolean;
  auto_tune: boolean;
  enabled: boolean;
  sort_order: number;
  created_at: string;
};
type VpnSession = {
  id: string;
  user_id: string;
  device_label: string | null;
  device_id: string | null;
  connected_at: string | null;
  disconnected_at: string | null;
  last_seen_at: string | null;
  bytes_up: number | null;
  bytes_down: number | null;
  status: string | null;
  app_version: string | null;
  server_profile_id: string | null;
};
type UsageRow = { bytes_up: number | null; bytes_down: number | null };
type ProfileForm = {
  name: string;
  tunnel_type: string;
  host: string;
  port: string;
  ssh_port: string;
  domain: string;
  public_key: string;
  dns_transport: string;
  dns_resolver: string;
  ssh_username: string;
  authoritative_mode: boolean;
  auto_tune: boolean;
  enabled: boolean;
};
const blankForm: ProfileForm = {
  name: "",
  tunnel_type: "dnstt_ssh",
  host: "",
  port: "5300",
  ssh_port: "22",
  domain: "",
  public_key: "",
  dns_transport: "udp",
  dns_resolver: "8.8.8.8:53",
  ssh_username: "",
  authoritative_mode: true,
  auto_tune: true,
  enabled: true,
};

function bytesLabel(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const tier = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
  return (value / Math.pow(1024, tier)).toFixed(tier > 1 ? 2 : 1) + " " + units[tier];
}
function dateLabel(value?: string | null): string {
  if (!value) return "—";
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString();
}
function Icon({ name }: { name: string }) {
  const paths: Record<string, string> = {
    grid: "M3 3h7v7H3z M14 3h7v7h-7z M14 14h7v7h-7z M3 14h7v7H3z",
    server: "M4 4h16v6H4z M4 14h16v6H4z M7 7h.01 M7 17h.01 M11 7h5 M11 17h5",
    device: "M7 2h10v20H7z M10 18h4",
    plus: "M12 5v14 M5 12h14",
    refresh: "M20 7v5h-5 M4 17v-5h5 M5.6 9a7 7 0 0 1 11.6-2L20 12 M4 12l2.8 5a7 7 0 0 0 11.6-2",
    logout: "M10 17l5-5-5-5 M15 12H3 M12 3h6a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-6",
    shield: "M12 22s8-4 8-11V5l-8-3-8 3v6c0 7 8 11 8 11z M9 12l2 2 4-4",
    edit: "M12 20h9 M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4Z",
    trash: "M3 6h18 M8 6V4h8v2 M19 6l-1 14H6L5 6 M10 11v5 M14 11v5",
    close: "M18 6 6 18 M6 6l12 12",
    check: "m5 12 4 4L19 6",
    globe: "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z M2 12h20 M12 2a15 15 0 0 1 0 20 M12 2a15 15 0 0 0 0 20",
    arrow: "M5 12h14 M13 6l6 6-6 6",
    lock: "M5 10h14v11H5z M8 10V7a4 4 0 0 1 8 0v3 M12 14v3",
    network: "M12 3v5 M5 21h14 M12 8 5 13v8 M12 8l7 5v8 M9 13h6",
  };
  return <svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name] || paths.grid} /></svg>;
}

export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const [view, setView] = useState<View>("overview");
  const [booting, setBooting] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [errorText, setErrorText] = useState("");
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [sessions, setSessions] = useState<VpnSession[]>([]);
  const [usage, setUsage] = useState<UsageRow[]>([]);
  const [loadingData, setLoadingData] = useState(false);
  const [loginEmail, setLoginEmail] = useState("erickturwa108@gmail.com");
  const [loginPassword, setLoginPassword] = useState("");
  const [editing, setEditing] = useState<Profile | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [form, setForm] = useState<ProfileForm>(blankForm);
  const [sshPassword, setSshPassword] = useState("");

  const activeSessions = useMemo(
    () => sessions.filter((s) => (s.status || "").toLowerCase() === "connected" && !s.disconnected_at),
    [sessions]
  );
  const totalUp = useMemo(() => usage.reduce((sum, row) => sum + Number(row.bytes_up || 0), 0), [usage]);
  const totalDown = useMemo(() => usage.reduce((sum, row) => sum + Number(row.bytes_down || 0), 0), [usage]);
  const totalTraffic = totalUp + totalDown;

  const loadData = useCallback(async () => {
    if (!supabase) return;
    setLoadingData(true);
    const [profileResult, usageResult, sessionResult] = await Promise.all([
      supabase.from("server_profiles").select("id,name,tunnel_type,host,port,ssh_port,domain,public_key,dns_transport,dns_resolver,ssh_username,authoritative_mode,auto_tune,enabled,sort_order,created_at").order("sort_order", { ascending: true }).order("created_at", { ascending: false }),
      supabase.from("usage_daily").select("bytes_up,bytes_down"),
      supabase.from("vpn_sessions").select("id,user_id,device_label,device_id,connected_at,disconnected_at,last_seen_at,bytes_up,bytes_down,status,app_version,server_profile_id").order("last_seen_at", { ascending: false }).limit(50),
    ]);
    if (profileResult.error || usageResult.error || sessionResult.error) {
      const firstError = profileResult.error || usageResult.error || sessionResult.error;
      setErrorText(firstError?.message || "Imeshindikana kusoma takwimu.");
    } else {
      setErrorText("");
    }
    setProfiles((profileResult.data || []) as Profile[]);
    setUsage((usageResult.data || []) as UsageRow[]);
    setSessions((sessionResult.data || []) as VpnSession[]);
    setLoadingData(false);
  }, []);

  const handleSession = useCallback(async (session: Session) => {
    if (!supabase) return;
    setBooting(true);
    const currentUser = session.user;
    const tokenRole = currentUser.app_metadata?.role;
    if (tokenRole !== "admin") {
      setUser(null);
      setBooting(false);
      setErrorText("Akaunti hii haijaidhinishwa kuwa admin. Hakikisha role=admin ipo kwenye app_metadata kisha ingia tena.");
      await supabase.auth.signOut();
      return;
    }
    setUser(currentUser);
    setErrorText("");
    await loadData();
    setBooting(false);
  }, [loadData]);

  useEffect(() => {
    if (!supabase) {
      setBooting(false);
      return;
    }
    let mounted = true;
    supabase.auth.getSession().then(({ data, error }) => {
      if (!mounted) return;
      if (error) setErrorText(error.message);
      if (data.session) void handleSession(data.session);
      else setBooting(false);
    });
    const { data } = supabase.auth.onAuthStateChange((_event, session) => {
      if (!mounted) return;
      if (session) void handleSession(session);
      else {
        setUser(null);
        setProfiles([]);
        setSessions([]);
        setUsage([]);
        setBooting(false);
      }
    });
    return () => {
      mounted = false;
      data.subscription.unsubscribe();
    };
  }, [handleSession]);

  useEffect(() => {
    if (!user || !supabase) return;
    const refreshTimer = window.setInterval(() => {
      void loadData();
    }, 15000);
    return () => window.clearInterval(refreshTimer);
  }, [user, loadData]);

  async function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!supabase) return;
    setBusy(true);
    setNotice("");
    setErrorText("");
    const { data, error } = await supabase.auth.signInWithPassword({ email: loginEmail.trim(), password: loginPassword });
    if (error) {
      setErrorText(error.message === "Invalid login credentials" ? "Email au password si sahihi." : error.message);
    } else if (data.session) {
      setLoginPassword("");
      await handleSession(data.session);
    }
    setBusy(false);
  }

  async function signOut() {
    if (!supabase) return;
    setBusy(true);
    await supabase.auth.signOut();
    setUser(null);
    setBusy(false);
  }

  function openNewProfile() {
    setEditing(null);
    setForm({ ...blankForm });
    setSshPassword("");
    setFormOpen(true);
  }
  function openEditProfile(profile: Profile) {
    setEditing(profile);
    setForm({
      name: profile.name,
      tunnel_type: profile.tunnel_type,
      host: profile.host,
      port: String(profile.port),
      ssh_port: String(profile.ssh_port || 22),
      domain: profile.domain || "",
      public_key: profile.public_key || "",
      dns_transport: profile.dns_transport || "udp",
      dns_resolver: profile.dns_resolver || "8.8.8.8:53",
      ssh_username: profile.ssh_username || "",
      authoritative_mode: profile.authoritative_mode,
      auto_tune: profile.auto_tune,
      enabled: profile.enabled,
    });
    setSshPassword("");
    setFormOpen(true);
  }

  async function saveProfile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!supabase) return;
    if (!form.name.trim() || !form.host.trim()) {
      setErrorText("Jaza jina la profile na server host.");
      return;
    }
    const serverPort = Number(form.port);
    const sshPort = Number(form.ssh_port);
    if (!Number.isInteger(serverPort) || serverPort < 1 || serverPort > 65535 || !Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535) {
      setErrorText("Port lazima iwe namba kati ya 1 na 65535.");
      return;
    }
    setBusy(true);
    setErrorText("");
    const payload = {
      name: form.name.trim(),
      tunnel_type: form.tunnel_type,
      host: form.host.trim(),
      port: serverPort,
      ssh_port: sshPort,
      domain: form.domain.trim() || null,
      public_key: form.public_key.trim() || null,
      dns_transport: form.dns_transport,
      dns_resolver: form.dns_resolver.trim(),
      ssh_username: form.ssh_username.trim() || null,
      authoritative_mode: form.authoritative_mode,
      auto_tune: form.auto_tune,
      enabled: form.enabled,
      sort_order: editing?.sort_order ?? profiles.length + 1,
      updated_at: new Date().toISOString(),
    };
    const result = editing
      ? await supabase.from("server_profiles").update(payload).eq("id", editing.id).select("id").single()
      : await supabase.from("server_profiles").insert(payload).select("id").single();
    if (result.error) {
      setBusy(false);
      setErrorText("Haikuweza kuhifadhi profile: " + result.error.message);
      return;
    }
    const profileId = editing?.id || result.data?.id;
    if (sshPassword.trim() && profileId) {
      const { data: sessionData } = await supabase.auth.getSession();
      if (!sessionData.session) {
        setBusy(false);
        setErrorText("Session imeisha. Ingia tena kabla ya kuhifadhi password ya SSH.");
        return;
      }
      try {
        const response = await fetch("/api/ssh-secret", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer " + sessionData.session.access_token,
          },
          body: JSON.stringify({ profileId, password: sshPassword }),
        });
        const responseBody = await response.json().catch(() => ({}));
        if (!response.ok) {
          setBusy(false);
          setErrorText("Profile imehifadhiwa, lakini password ya SSH haikuhifadhiwa: " + (responseBody.error || "Server error"));
          return;
        }
      } catch {
        setBusy(false);
        setErrorText("Profile imehifadhiwa, lakini server haikupatikana kuhifadhi password ya SSH. Jaribu tena.");
        return;
      }
    }
    setBusy(false);
    setFormOpen(false);
    setSshPassword("");
    setNotice(sshPassword.trim()
      ? (editing ? "Profile imesasishwa; password ya SSH imesimbwa na kuhifadhiwa salama." : "Profile na password ya SSH vimehifadhiwa salama.")
      : (editing ? "Profile imesasishwa." : "Profile mpya imehifadhiwa."));
    await loadData();
  }

  async function deleteProfile(profile: Profile) {
    if (!supabase || !window.confirm("Una uhakika unataka kufuta profile " + profile.name + "?")) return;
    const { error } = await supabase.from("server_profiles").delete().eq("id", profile.id);
    if (error) setErrorText("Imeshindikana kufuta profile: " + error.message);
    else {
      setNotice("Profile imefutwa.");
      await loadData();
    }
  }

  if (!isSupabaseConfigured || !supabase) {
    return <main className="setup-screen"><div className="setup-card"><div className="brand-mark">E</div><p className="eyebrow">ETUZA TUNNEL PLUS</p><h1>Supabase haijaunganishwa</h1><p>Weka VITE_SUPABASE_URL na VITE_SUPABASE_ANON_KEY kwenye Vercel Environment Variables, kisha redeploy.</p></div></main>;
  }

  if (booting) {
    return <main className="loading-screen"><div className="brand-mark">E</div><div className="loader" /><p>Inaandaa dashboard salama…</p></main>;
  }

  if (!user) {
    return (
      <main className="login-screen">
        <div className="login-art">
          <div className="art-glow glow-a" /><div className="art-glow glow-b" />
          <div className="art-copy">
            <div className="brand-lockup"><div className="brand-mark">E</div><span>ETUZA <b>TUNNEL PLUS</b></span></div>
            <div className="art-label"><span className="pulse-dot" /> SECURE NETWORK CONTROL</div>
            <h1>One control room.<br /><span>Your entire network.</span></h1>
            <p>Dhibiti server profiles, connections na matumizi ya data kwa sehemu moja.</p>
            <div className="art-lines"><i /><i /><i /><i /></div>
          </div>
          <div className="art-footer">ETUZA NETWORK SYSTEMS <span>ADMIN ACCESS ONLY</span></div>
        </div>
        <div className="login-panel">
          <form className="login-card" onSubmit={signIn}>
            <div className="mobile-brand"><div className="brand-mark">E</div><span>ETUZA TUNNEL PLUS</span></div>
            <div className="eyebrow">WELCOME BACK</div>
            <h2>Admin sign in</h2>
            <p className="muted">Ingia kwa akaunti yako ya admin ili kuendelea.</p>
            <label>Email address<input type="email" autoComplete="username" value={loginEmail} onChange={(e) => setLoginEmail(e.target.value)} required /></label>
            <label>Password<input type="password" autoComplete="current-password" value={loginPassword} onChange={(e) => setLoginPassword(e.target.value)} required /></label>
            {errorText && <div className="alert error"><Icon name="shield" />{errorText}</div>}
            <button className="primary-btn full-btn" type="submit" disabled={busy}>{busy ? "Inaingia…" : "Ingia kwenye dashboard"}<Icon name="arrow" /></button>
            <div className="login-security"><Icon name="lock" /> Admin access is protected by Supabase Auth + RLS</div>
          </form>
        </div>
      </main>
    );
  }

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand-lockup side-brand"><div className="brand-mark">E</div><span>ETUZA <b>TUNNEL PLUS</b></span></div>
        <div className="side-caption">CONTROL CENTER</div>
        <nav className="nav-list">
          <button className={view === "overview" ? "nav-item active" : "nav-item"} onClick={() => setView("overview")}><Icon name="grid" /> Overview</button>
          <button className={view === "servers" ? "nav-item active" : "nav-item"} onClick={() => setView("servers")}><Icon name="server" /> Server profiles <span className="nav-count">{profiles.length}</span></button>
          <button className={view === "sessions" ? "nav-item active" : "nav-item"} onClick={() => setView("sessions")}><Icon name="device" /> Connected devices <span className="nav-count">{activeSessions.length}</span></button>
        </nav>
        <div className="sidebar-bottom">
          <div className="secure-box"><div className="secure-icon"><Icon name="shield" /></div><div><b>Protected access</b><span>Admin session active</span></div><i /></div>
          <button className="nav-item logout-item" onClick={signOut} disabled={busy}><Icon name="logout" /> Sign out</button>
          <div className="side-version">ETUZA TUNNEL PLUS <span>ADMIN CONSOLE</span></div>
        </div>
      </aside>

      <main className="main-area">
        <header className="topbar">
          <div className="crumb"><span>ETUZA</span><b>/</b>{view === "overview" ? "Overview" : view === "servers" ? "Server profiles" : "Connected devices"}</div>
          <div className="top-actions">
            <button className="icon-btn" onClick={() => void loadData()} title="Refresh data" disabled={loadingData}><Icon name="refresh" /></button>
            <div className="user-chip"><div className="avatar">EA</div><div><b>ETUZA ADMIN</b><span>{user.email}</span></div><i className="online-dot" /></div>
          </div>
        </header>

        <div className="page-content">
          {notice && <div className="alert success"><Icon name="check" />{notice}<button onClick={() => setNotice("")}><Icon name="close" /></button></div>}
          {errorText && <div className="alert error"><Icon name="shield" />{errorText}<button onClick={() => setErrorText("")}><Icon name="close" /></button></div>}

          {view === "overview" && (
            <>
              <div className="page-heading"><div><div className="eyebrow">NETWORK OVERVIEW</div><h1>Dashboard</h1><p>Muhtasari wa matumizi na hali ya connections zako.</p></div><button className="secondary-btn" onClick={() => void loadData()} disabled={loadingData}><Icon name="refresh" /> {loadingData ? "Refreshing…" : "Refresh data"}</button></div>
              <div className="stat-grid">
                <div className="stat-card"><div className="stat-top"><span>Total data usage</span><div className="stat-icon teal"><Icon name="network" /></div></div><strong>{bytesLabel(totalTraffic)}</strong><small>Upload + download recorded</small><div className="stat-split"><span>↑ {bytesLabel(totalUp)}</span><span>↓ {bytesLabel(totalDown)}</span></div></div>
                <div className="stat-card"><div className="stat-top"><span>Connected devices</span><div className="stat-icon green"><Icon name="device" /></div></div><strong>{activeSessions.length}</strong><small>Sessions marked as connected</small><div className="stat-progress"><i style={{ width: Math.min(activeSessions.length * 10, 100) + "%" }} /></div></div>
                <div className="stat-card"><div className="stat-top"><span>Server profiles</span><div className="stat-icon blue"><Icon name="server" /></div></div><strong>{profiles.length}</strong><small>{profiles.filter((p) => p.enabled).length} enabled profiles</small><div className="stat-foot"><span className="status-dot" /> Profile inventory</div></div>
                <div className="stat-card"><div className="stat-top"><span>VPN sessions</span><div className="stat-icon purple"><Icon name="globe" /></div></div><strong>{sessions.length}</strong><small>Latest recorded sessions</small><div className="stat-foot">Last activity: {dateLabel(sessions[0]?.last_seen_at || sessions[0]?.connected_at)}</div></div>
              </div>

              <section className="panel">
                <div className="panel-head"><div><h2>Recent connections</h2><p>Vifaa vilivyoonekana kwenye VPN sessions</p></div><button className="text-btn" onClick={() => setView("sessions")}>View all <Icon name="arrow" /></button></div>
                <SessionTable sessions={sessions.slice(0, 6)} profiles={profiles} />
              </section>
              <section className="panel quick-panel">
                <div><div className="eyebrow">QUICK ACTION</div><h2>Manage server configurations</h2><p>Ongeza au badilisha DNSTT + SSH na Slipstream + SSH profiles.</p></div>
                <button className="primary-btn" onClick={() => { setView("servers"); openNewProfile(); }}><Icon name="plus" /> Add server profile</button>
              </section>
            </>
          )}

          {view === "servers" && (
            <>
              <div className="page-heading"><div><div className="eyebrow">TUNNEL CONFIGURATION</div><h1>Server profiles</h1><p>Hifadhi taarifa za DNSTT + SSH na Slipstream + SSH.</p></div><button className="primary-btn" onClick={openNewProfile}><Icon name="plus" /> Add profile</button></div>
              <div className="profile-summary"><div><span>All profiles</span><b>{profiles.length}</b></div><div><span>Enabled</span><b>{profiles.filter((p) => p.enabled).length}</b></div><div><span>DNSTT + SSH</span><b>{profiles.filter((p) => p.tunnel_type.toLowerCase().includes("dnstt")).length}</b></div><div><span>Slipstream + SSH</span><b>{profiles.filter((p) => p.tunnel_type.toLowerCase().includes("slipstream")).length}</b></div></div>
              {profiles.length === 0 ? <div className="empty-state"><div className="empty-icon"><Icon name="server" /></div><h3>No server profiles yet</h3><p>Ongeza profile yako ya kwanza ya DNSTT + SSH au Slipstream + SSH.</p><button className="primary-btn" onClick={openNewProfile}><Icon name="plus" /> Add first profile</button></div> : <div className="profile-grid">{profiles.map((profile) => <article className="profile-card" key={profile.id}><div className="profile-card-top"><div className={profile.tunnel_type.toLowerCase().includes("slipstream") ? "protocol-icon purple" : "protocol-icon teal"}><Icon name="server" /></div><span className={profile.enabled ? "pill enabled" : "pill disabled"}>{profile.enabled ? "Enabled" : "Disabled"}</span></div><div className="profile-type">{profile.tunnel_type === "dnstt_ssh" ? "DNSTT + SSH" : profile.tunnel_type === "slipstream_ssh" ? "Slipstream + SSH" : profile.tunnel_type}</div><h3>{profile.name}</h3><div className="host-line"><Icon name="globe" />{profile.host}:{profile.port}</div><div className="profile-details"><div><span>Domain</span><b>{profile.domain || "Not set"}</b></div><div><span>DNS resolver</span><b>{profile.dns_resolver}</b></div><div><span>SSH username</span><b>{profile.ssh_username || "Not set"}</b></div><div><span>SSH port</span><b>{profile.ssh_port || 22}</b></div></div><div className="profile-card-actions"><button className="secondary-btn small" onClick={() => openEditProfile(profile)}><Icon name="edit" /> Edit</button><button className="danger-btn small" onClick={() => void deleteProfile(profile)}><Icon name="trash" /> Delete</button></div></article>)}</div>}
            </>
          )}

          {view === "sessions" && (
            <>
              <div className="page-heading"><div><div className="eyebrow">LIVE DEVICE ACTIVITY</div><h1>Connected devices</h1><p>Sessions zilizorekodiwa na VPN app.</p></div><button className="secondary-btn" onClick={() => void loadData()} disabled={loadingData}><Icon name="refresh" /> Refresh data</button></div>
              <div className="session-summary"><div><b>{activeSessions.length}</b><span>Currently connected</span></div><div><b>{sessions.length}</b><span>Recent sessions</span></div><div><b>{bytesLabel(sessions.reduce((sum, s) => sum + Number(s.bytes_up || 0) + Number(s.bytes_down || 0), 0))}</b><span>Traffic in loaded sessions</span></div></div>
              <section className="panel"><div className="panel-head"><div><h2>Device activity</h2><p>Orodha ya sessions 50 za mwisho</p></div></div><SessionTable sessions={sessions} profiles={profiles} /></section>
            </>
          )}
        </div>
      </main>

      {formOpen && (
        <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) { setFormOpen(false); setSshPassword(""); } }}>
          <div className="profile-modal">
            <div className="modal-head"><div><div className="eyebrow">{editing ? "EDIT CONFIGURATION" : "NEW CONFIGURATION"}</div><h2>{editing ? "Edit server profile" : "Add server profile"}</h2></div><button className="icon-btn" onClick={() => { setFormOpen(false); setSshPassword(""); }}><Icon name="close" /></button></div>
            <form onSubmit={saveProfile}>
              <div className="form-grid">
                <label className="wide">Profile name<input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Example: Tanzania Premium 01" required /></label>
                <label className="wide">Tunnel type<select value={form.tunnel_type} onChange={(e) => setForm({ ...form, tunnel_type: e.target.value })}><option value="dnstt_ssh">DNSTT + SSH</option><option value="slipstream_ssh">Slipstream + SSH</option></select></label>
                <label className="wide">Server / Host<input value={form.host} onChange={(e) => setForm({ ...form, host: e.target.value })} placeholder="server.example.com or IP address" required /></label>
                <label>Server port<input type="number" min="1" max="65535" value={form.port} onChange={(e) => setForm({ ...form, port: e.target.value })} required /></label>
                <label>SSH port<input type="number" min="1" max="65535" value={form.ssh_port} onChange={(e) => setForm({ ...form, ssh_port: e.target.value })} required /></label>
                <label className="wide">Domain<input value={form.domain} onChange={(e) => setForm({ ...form, domain: e.target.value })} placeholder="tunnel.example.com" /></label>
                <label className="wide">DNSTT Public Key<input value={form.public_key} onChange={(e) => setForm({ ...form, public_key: e.target.value })} placeholder="Paste the DNSTT server public key" /></label>
                <label>DNS transport<select value={form.dns_transport} onChange={(e) => setForm({ ...form, dns_transport: e.target.value })}><option value="udp">UDP</option><option value="tcp">TCP</option><option value="dot">DNS over TLS (DoT)</option><option value="doh">DNS over HTTPS (DoH)</option></select></label>
                <label>DNS resolver<input value={form.dns_resolver} onChange={(e) => setForm({ ...form, dns_resolver: e.target.value })} placeholder="8.8.8.8:53" /></label>
                <label>SSH username<input value={form.ssh_username} onChange={(e) => setForm({ ...form, ssh_username: e.target.value })} placeholder="username" /></label>
                <label>SSH password<input type="password" autoComplete="new-password" value={sshPassword} onChange={(e) => setSshPassword(e.target.value)} placeholder={editing ? "Blank = keep saved password" : "Enter SSH password"} /></label>
              </div>
              <div className="security-note"><Icon name="lock" /><span><b>Encrypted SSH credential storage.</b> Password inasimbwa kwa AES-256-GCM kwenye server kabla ya kuhifadhiwa. Haionekani kama plain text kwenye database; ukihariri profile, acha sehemu hii wazi ili kubakiza password iliyopo.</span></div>
              <div className="toggle-grid">
                <label className="toggle-row"><span><b>Authoritative mode</b><small>Enable authoritative DNS mode</small></span><input type="checkbox" checked={form.authoritative_mode} onChange={(e) => setForm({ ...form, authoritative_mode: e.target.checked })} /></label>
                <label className="toggle-row"><span><b>Auto-tune</b><small>Allow automatic tunnel tuning</small></span><input type="checkbox" checked={form.auto_tune} onChange={(e) => setForm({ ...form, auto_tune: e.target.checked })} /></label>
                <label className="toggle-row"><span><b>Profile enabled</b><small>Make profile visible to authenticated apps</small></span><input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} /></label>
              </div>
              <div className="modal-actions"><button type="button" className="secondary-btn" onClick={() => { setFormOpen(false); setSshPassword(""); }}>Cancel</button><button type="submit" className="primary-btn" disabled={busy}>{busy ? "Saving…" : editing ? "Save changes" : "Save profile"}<Icon name="check" /></button></div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

function SessionTable({ sessions, profiles }: { sessions: VpnSession[]; profiles: Profile[] }) {
  const profileName = (id: string | null) => profiles.find((p) => p.id === id)?.name || "—";
  if (!sessions.length) return <div className="table-empty"><div className="empty-icon"><Icon name="device" /></div><b>No device sessions found</b><span>Connection data itaonekana baada ya VPN app kurekodi sessions.</span></div>;
  return <div className="table-wrap"><table><thead><tr><th>Device</th><th>Server profile</th><th>Traffic</th><th>Last seen</th><th>Status</th></tr></thead><tbody>{sessions.map((session) => <tr key={session.id}><td><div className="device-cell"><div className="device-avatar"><Icon name="device" /></div><div><b>{session.device_label || "Unknown device"}</b><span>{session.device_id || session.user_id.slice(0, 8)}</span></div></div></td><td>{profileName(session.server_profile_id)}</td><td><div className="traffic-cell"><span>↑ {bytesLabel(Number(session.bytes_up || 0))}</span><span>↓ {bytesLabel(Number(session.bytes_down || 0))}</span></div></td><td>{dateLabel(session.last_seen_at || session.connected_at)}</td><td><span className={(session.status || "").toLowerCase() === "connected" && !session.disconnected_at ? "status-label on" : "status-label off"}><i />{(session.status || "").toLowerCase() === "connected" && !session.disconnected_at ? "Connected" : "Offline"}</span></td></tr>)}</tbody></table></div>;
}
