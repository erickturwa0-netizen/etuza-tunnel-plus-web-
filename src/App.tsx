import { useCallback, useEffect, useMemo, useState } from "react";
import type { FormEvent } from "react";
import type { Session, User } from "@supabase/supabase-js";
import { isSupabaseConfigured, supabase } from "./lib/supabase";
import HubAdmin from "./HubAdmin";
import AiAdmin from "./AiAdmin";
import Socks5ProxyAdmin from "./Socks5ProxyAdmin";
import SSHManager from "./SSHManager";
type View = "overview" | "servers" | "ssh" | "sessions" | "access" | "hub" | "ai";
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
  slipstream_connection_method: string;
  slipstream_socks_username: string;
  vless_server_port: number;
  vless_ws_path: string;
  vless_tls: boolean;
  vless_sni: string | null;
  vless_uuid_configured: boolean;
  authoritative_mode: boolean;
  auto_tune: boolean;
  slipstream_keep_alive_interval: number;
  slipstream_idle_timeout_seconds: number;
  slipstream_congestion_control: string;
  slipstream_gso: boolean;
  enabled: boolean;
  access_code_required: boolean;
  access_grace_seconds: number;
  sort_order: number;
  created_at: string;
};
type VpnSession = {
  id: string;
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
type AccessSettings = { id: number; enabled: boolean; grace_seconds: number; updated_at: string; updated_by: string | null };
type AccessCodeRow = { id: string; server_profile_id: string | null; duration_seconds: number; redeem_by: string; used_at: string | null; used_device_id: string | null; revoked_at: string | null; created_at: string };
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
  slipstream_connection_method: string;
  slipstream_socks_username: string;
  vless_server_port: string;
  vless_ws_path: string;
  vless_tls: boolean;
  vless_sni: string;
  slipstream_keep_alive_interval: string;
  slipstream_idle_timeout_seconds: string;
  slipstream_congestion_control: string;
  slipstream_gso: boolean;
  authoritative_mode: boolean;
  auto_tune: boolean;
  enabled: boolean;
  access_code_required: boolean;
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
  slipstream_connection_method: "ssh",
  slipstream_socks_username: "",
  vless_server_port: "10086",
  vless_ws_path: "/vless",
  vless_tls: false,
  vless_sni: "",
  slipstream_keep_alive_interval: "5000",
  slipstream_idle_timeout_seconds: "1800",
  slipstream_congestion_control: "bbr",
  slipstream_gso: false,
  authoritative_mode: true,
  auto_tune: true,
  enabled: true,
  access_code_required: false,
};
function profileLogoUrl(profile: Profile): string | null {
  const hint = [profile.name, profile.host, profile.domain, profile.dns_resolver].filter(Boolean).join(" ");
  return /halotel|169\\.255\\.187\\.(57|58)/i.test(hint)
    ? "https://logos.hunter.io/halotel.co.tz"
    : null;
}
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
function isSessionOnline(session: VpnSession): boolean {
  const lastSeen = session.last_seen_at || session.connected_at;
  if ((session.status || "").toLowerCase() !== "connected" || session.disconnected_at || !lastSeen) return false;
  const lastSeenMs = new Date(lastSeen).getTime();
  return Number.isFinite(lastSeenMs) && Date.now() - lastSeenMs <= 150_000;
}
function Icon({ name }: { name: string }) {
  const paths: Record<string, string> = {
    grid: "M3 3h7v7H3z M14 3h7v7h-7z M14 14h7v7h-7z M3 14h7v7H3z",
    server: "M4 4h16v6H4z M4 14h16v6H4z M7 7h.01 M7 17h.01 M11 7h5 M11 17h5",
    ssh: "M4 5h16v14H4z M7 9l3 3-3 3 M12 15h5",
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
    film: "M4 4h16v16H4z M4 9h16 M4 15h16 M9 4v5 M15 4v5 M9 15v5 M15 15v5",
    ai: "M12 3a4 4 0 0 0-4 4v1H7a3 3 0 0 0 0 6h1v1a4 4 0 0 0 8 0v-1h1a3 3 0 0 0 0-6h-1V7a4 4 0 0 0-4-4z M9 11h.01 M15 11h.01 M9 16h6",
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
  const [accessSettings, setAccessSettings] = useState<AccessSettings>({ id: 1, enabled: false, grace_seconds: 60, updated_at: "", updated_by: null });
  const [accessCodes, setAccessCodes] = useState<AccessCodeRow[]>([]);
  const [codeDuration, setCodeDuration] = useState("3600");
  const [selectedAccessServerId, setSelectedAccessServerId] = useState("");
  const [generatedCode, setGeneratedCode] = useState<string | null>(null);
  const [accessBusy, setAccessBusy] = useState(false);
  const [loadingData, setLoadingData] = useState(false);
  const [loginEmail, setLoginEmail] = useState("erickturwa108@gmail.com");
  const [loginPassword, setLoginPassword] = useState("");
  const [editing, setEditing] = useState<Profile | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [form, setForm] = useState<ProfileForm>(blankForm);
  const [sshPassword, setSshPassword] = useState("");
  const [slipstreamSocksPassword, setSlipstreamSocksPassword] = useState("");
  const [clearSlipstreamSocksPassword, setClearSlipstreamSocksPassword] = useState(false);
  const [vlessUuid, setVlessUuid] = useState("");
  const [clearVlessUuid, setClearVlessUuid] = useState(false);
  const activeSessions = useMemo(
    () => sessions.filter(isSessionOnline),
    [sessions]
  );
  const totalUp = useMemo(() => usage.reduce((sum, row) => sum + Number(row.bytes_up || 0), 0), [usage]);
  const totalDown = useMemo(() => usage.reduce((sum, row) => sum + Number(row.bytes_down || 0), 0), [usage]);
  const totalTraffic = totalUp + totalDown;
  const selectedCodeServer = profiles.find((profile) => profile.id === selectedAccessServerId) || profiles[0];
  const loadData = useCallback(async () => {
    if (!supabase) return;
    setLoadingData(true);
    const [profileResult, usageResult, sessionResult, accessSettingsResult, accessCodesResult] = await Promise.all([
      supabase.from("server_profiles").select("id,name,tunnel_type,host,port,ssh_port,domain,public_key,dns_transport,dns_resolver,ssh_username,slipstream_connection_method,slipstream_socks_username,vless_server_port,vless_ws_path,vless_tls,vless_sni,vless_uuid_enc,authoritative_mode,auto_tune,slipstream_keep_alive_interval,slipstream_idle_timeout_seconds,slipstream_congestion_control,slipstream_gso,enabled,access_code_required,access_grace_seconds,sort_order,created_at").order("sort_order", { ascending: true }).order("created_at", { ascending: false }),
      supabase.from("vpn_device_usage_daily").select("bytes_up,bytes_down"),
      supabase.from("vpn_device_sessions").select("id,device_label,device_id,connected_at,disconnected_at,last_seen_at,bytes_up,bytes_down,status,app_version,server_profile_id").order("last_seen_at", { ascending: false }).limit(50),
      supabase.from("vpn_access_settings").select("id,enabled,grace_seconds,updated_at,updated_by").eq("id", 1).maybeSingle(),
      supabase.from("vpn_access_codes").select("id,server_profile_id,duration_seconds,redeem_by,used_at,used_device_id,revoked_at,created_at").order("created_at", { ascending: false }).limit(10),
    ]);
    if (profileResult.error || usageResult.error || sessionResult.error) {
      const firstError = profileResult.error || usageResult.error || sessionResult.error;
      setErrorText(firstError?.message || "Imeshindikana kusoma takwimu.");
    } else {
      setErrorText("");
    }
    setProfiles((profileResult.data || []).map((profile: Record<string, unknown>) => {
      const { vless_uuid_enc: encryptedUuid, ...safeProfile } = profile;
      return { ...safeProfile, vless_uuid_configured: Boolean(encryptedUuid) };
    }) as Profile[]);
    setUsage((usageResult.data || []) as UsageRow[]);
    setSessions((sessionResult.data || []) as VpnSession[]);
    if (accessSettingsResult.data) setAccessSettings(accessSettingsResult.data as AccessSettings);
    setAccessCodes((accessCodesResult.data || []) as AccessCodeRow[]);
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
    setSlipstreamSocksPassword("");
    setClearSlipstreamSocksPassword(false);
    setVlessUuid("");
    setClearVlessUuid(false);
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
      dns_transport: "udp",
      dns_resolver: profile.dns_resolver || "8.8.8.8:53",
      ssh_username: profile.ssh_username || "",
      slipstream_connection_method: profile.slipstream_connection_method || "ssh",
      slipstream_socks_username: profile.slipstream_socks_username || "",
      vless_server_port: String(profile.vless_server_port || 10086),
      vless_ws_path: profile.vless_ws_path || "/vless",
      vless_tls: Boolean(profile.vless_tls),
      vless_sni: profile.vless_sni || "",
      slipstream_keep_alive_interval: String(profile.slipstream_keep_alive_interval || 5000),
      slipstream_idle_timeout_seconds: String(profile.slipstream_idle_timeout_seconds ?? 1800),
      slipstream_congestion_control: profile.slipstream_congestion_control || "bbr",
      slipstream_gso: Boolean(profile.slipstream_gso),
      authoritative_mode: profile.authoritative_mode,
      auto_tune: profile.auto_tune,
      enabled: profile.enabled,
      access_code_required: profile.access_code_required,
    });
    setSshPassword("");
    setSlipstreamSocksPassword("");
    setClearSlipstreamSocksPassword(false);
    setVlessUuid("");
    setClearVlessUuid(false);
    setFormOpen(true);
  }
  async function saveProfile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!supabase) return;
    const isSlowDnsVless = form.tunnel_type === "slowdns_vless";
    if (!form.name.trim() || (!isSlowDnsVless && !form.host.trim()) ||
        (isSlowDnsVless && (!form.domain.trim() || !form.public_key.trim()))) {
      setErrorText(isSlowDnsVless
        ? "Jaza jina, Slow DNS domain na DNSTT public key."
        : "Jaza jina la profile na server host.");
      return;
    }
    const serverPort = Number(form.port);
    const vlessServerPort = Number(form.vless_server_port);
    if (isSlowDnsVless && (
      !Number.isInteger(vlessServerPort) || vlessServerPort < 1024 || vlessServerPort > 65535 ||
      !form.vless_ws_path.trim().startsWith("/") ||
      (!editing?.vless_uuid_configured && !vlessUuid.trim()) ||
      (vlessUuid.trim() && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(vlessUuid.trim()))
    )) {
      setErrorText("Weka UUID sahihi, VLESS local port 1024–65535 na WebSocket path inayoanza na /.");
      return;
    }
    const normalizedUuid = vlessUuid.trim();
    const domain = isSlowDnsVless ? form.domain.trim() : form.domain.trim();
    const effectiveHost = isSlowDnsVless ? form.domain.trim() : form.host.trim();
    
    const sshPort = Number(form.ssh_port);
    const useSlipstreamSocks = form.tunnel_type === "slipstream_ssh" && form.slipstream_connection_method === "socks";
    if (!isSlowDnsVless && (!Number.isInteger(serverPort) || serverPort < 1 || serverPort > 65535 || (!useSlipstreamSocks && (!Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535)))) {
      setErrorText("Port lazima iwe namba kati ya 1 na 65535.");
      return;
    }
    const keepAlive = Number(form.slipstream_keep_alive_interval);
    if (form.tunnel_type === "slipstream_ssh" && (!Number.isInteger(keepAlive) || keepAlive < 1 || keepAlive > 65535)) {
      setErrorText("Keep-Alive Interval lazima iwe kati ya 1 na 65535 ms.");
      return;
    }
    const idleTimeout = Number(form.slipstream_idle_timeout_seconds);
    if (form.tunnel_type === "slipstream_ssh" && ![0, 1800].includes(idleTimeout)) {
      setErrorText("QUIC Idle Timeout lazima iwe 1800 seconds au 0 (never timeout).");
      return;
    }
    if (form.tunnel_type === "slipstream_ssh" && !["bbr", "dcubic"].includes(form.slipstream_congestion_control)) {
      setErrorText("Chagua congestion control inayoungwa mkono.");
      return;
    }
    setBusy(true);
    setErrorText("");
    const payload = {
      name: form.name.trim(),
      tunnel_type: form.tunnel_type,
      host: effectiveHost,
      port: isSlowDnsVless ? 5300 : serverPort,
      ssh_port: isSlowDnsVless || useSlipstreamSocks ? (Number.isInteger(sshPort) && sshPort >= 1 && sshPort <= 65535 ? sshPort : 22) : sshPort,
      domain: domain || null,
      public_key: form.public_key.trim() || null,
      dns_transport: "udp",
      dns_resolver: form.dns_resolver.trim(),
      ssh_username: isSlowDnsVless || useSlipstreamSocks ? null : form.ssh_username.trim() || null,
      vless_server_port: isSlowDnsVless ? vlessServerPort : 10086,
      vless_ws_path: isSlowDnsVless ? form.vless_ws_path.trim() : "/vless",
      vless_tls: isSlowDnsVless && form.vless_tls,
      vless_sni: isSlowDnsVless && form.vless_tls ? form.vless_sni.trim() || null : null,
      slipstream_connection_method: form.tunnel_type === "slipstream_ssh" ? form.slipstream_connection_method : "ssh",
      slipstream_socks_username: useSlipstreamSocks && !clearSlipstreamSocksPassword ? form.slipstream_socks_username.trim() || null : null,
      authoritative_mode: form.authoritative_mode,
      slipstream_keep_alive_interval: form.tunnel_type === "slipstream_ssh" ? keepAlive : 5000,
      slipstream_idle_timeout_seconds: form.tunnel_type === "slipstream_ssh" ? idleTimeout : 1800,
      slipstream_congestion_control: form.tunnel_type === "slipstream_ssh" ? form.slipstream_congestion_control : "bbr",
      slipstream_gso: form.tunnel_type === "slipstream_ssh" && form.slipstream_gso,
      auto_tune: form.auto_tune,
      enabled: form.enabled,
      access_code_required: form.access_code_required,
      access_grace_seconds: 25,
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
    if (!isSlowDnsVless && !useSlipstreamSocks && sshPassword.trim() && profileId) {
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
          body: JSON.stringify({ profileId, password: sshPassword, secretType: "ssh" }),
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

    if (useSlipstreamSocks && profileId && (slipstreamSocksPassword.trim() || clearSlipstreamSocksPassword)) {
      const { data: sessionData } = await supabase.auth.getSession();
      if (!sessionData.session) {
        setBusy(false);
        setErrorText("Session imeisha. Ingia tena kabla ya kuhifadhi credentials za SOCKS5.");
        return;
      }
      try {
        const response = await fetch("/api/ssh-secret", {
          method: clearSlipstreamSocksPassword ? "DELETE" : "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer " + sessionData.session.access_token,
          },
          body: JSON.stringify(clearSlipstreamSocksPassword ? { profileId, secretType: "slipstream_socks" } : { profileId, password: slipstreamSocksPassword, secretType: "slipstream_socks" }),
        });
        const responseBody = await response.json().catch(() => ({}));
        if (!response.ok) {
          setBusy(false);
          setErrorText("Profile imehifadhiwa, lakini password ya SOCKS5 haikubadilishwa: " + (responseBody.error || "Server error"));
          return;
        }
      } catch {
        setBusy(false);
        setErrorText("Profile imehifadhiwa, lakini server haikupatikana kuhifadhi password ya SOCKS5. Jaribu tena.");
        return;
      }
    }
    if (isSlowDnsVless && profileId && (normalizedUuid || clearVlessUuid)) {
      const { data: sessionData } = await supabase.auth.getSession();
      if (!sessionData.session) {
        setBusy(false);
        setErrorText("Session imeisha. Ingia tena kabla ya kuhifadhi VLESS UUID.");
        return;
      }
      try {
        const response = await fetch("/api/ssh-secret", {
          method: clearVlessUuid ? "DELETE" : "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer " + sessionData.session.access_token,
          },
          body: JSON.stringify(clearVlessUuid
            ? { profileId, secretType: "vless_uuid" }
            : { profileId, password: normalizedUuid, secretType: "vless_uuid" }),
        });
        const responseBody = await response.json().catch(() => ({}));
        if (!response.ok) {
          setBusy(false);
          setErrorText("Profile imehifadhiwa, lakini VLESS UUID haikuhifadhiwa: " + (responseBody.error || "Server error"));
          return;
        }
      } catch {
        setBusy(false);
        setErrorText("Profile imehifadhiwa, lakini server haikupatikana kuhifadhi VLESS UUID. Jaribu tena.");
        return;
      }
    }

    setBusy(false);
    setFormOpen(false);
    setSshPassword("");
    setSlipstreamSocksPassword("");
    setClearSlipstreamSocksPassword(false);
    setVlessUuid("");
    setClearVlessUuid(false);
    setNotice("Profile imesasishwa. Credentials zilizowekwa zimesimbwa na kuhifadhiwa salama.");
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
  async function handleServerGateChange(profileId: string, enabled: boolean) {
    if (!supabase || !user) return;
    setAccessBusy(true);
    setErrorText("");
    const { error } = await supabase.from("server_profiles")
      .update({ access_code_required: enabled, access_grace_seconds: 25, updated_at: new Date().toISOString() })
      .eq("id", profileId);
    setAccessBusy(false);
    if (error) {
      setErrorText("Imeshindikana kubadilisha gate ya server: " + error.message);
      return;
    }
    setProfiles((current) => current.map((profile) => profile.id === profileId
      ? { ...profile, access_code_required: enabled, access_grace_seconds: 25 }
      : profile));
    setNotice(enabled
      ? "Gate imewashwa kwa server hii pekee. Kifaa kitaunganishwa kwa sekunde 25 kabla ya kuombwa code."
      : "Gate imezimwa kwa server hii pekee. Server nyingine hazijabadilika.");
  }
  async function createAccessCode() {
    if (!supabase || !user) return;
    if (!window.crypto?.subtle) {
      setErrorText("Browser hii haiwezi kutengeneza code salama. Tumia browser ya kisasa yenye HTTPS.");
      return;
    }
    setAccessBusy(true);
    setErrorText("");
    try {
      const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
      const random = new Uint8Array(24);
      window.crypto.getRandomValues(random);
      const raw = Array.from(random, (value) => alphabet[value & 31]).join("");
      const groups = raw.match(/.{4}/g) ?? [raw];
      const code = "ETZ-" + groups.join("-");
      const normalized = code.toUpperCase().replace(/[^A-Z0-9]/g, "");
      const digest = await window.crypto.subtle.digest("SHA-256", new TextEncoder().encode(normalized));
      const codeHash = Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, "0")).join("");
      const codeServerId = selectedCodeServer?.id;
      if (!codeServerId) throw new Error("Chagua server ambayo code hii itafungua.");
      if (!selectedCodeServer?.access_code_required) throw new Error("Washa Access Code Gate ya server hii kwanza.");
      const redeemBy = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      const { error } = await supabase.from("vpn_access_codes").insert({
        code_hash: codeHash,
        server_profile_id: codeServerId,
        duration_seconds: Number(codeDuration),
        redeem_by: redeemBy,
        created_by: user.id,
      });
      if (error) throw error;
      setGeneratedCode(code);
      setNotice("Code ya server uliyochagua imetengenezwa. Itatumika mara moja tu kwenye server hiyo.");
      await loadData();
    } catch (error) {
      setErrorText("Imeshindikana kutengeneza code: " + (error instanceof Error ? error.message : "Database error"));
    } finally {
      setAccessBusy(false);
    }
  }
  async function copyGeneratedCode() {
    if (!generatedCode) return;
    try {
      await navigator.clipboard.writeText(generatedCode);
      setNotice("Code imenakiliwa.");
    } catch {
      setErrorText("Browser haikuruhusu kunakili. Chagua code kwenye skrini na uinakili mwenyewe.");
    }
  }
  async function revokeAccessCode(codeId: string) {
    if (!supabase) return;
    const { error } = await supabase.from("vpn_access_codes")
      .update({ revoked_at: new Date().toISOString() })
      .eq("id", codeId).is("used_at", null).is("revoked_at", null);
    if (error) setErrorText("Imeshindikana kufuta code: " + error.message);
    else {
      setNotice("Code imefutwa na haiwezi kutumika.");
      await loadData();
    }
  }
  async function revokeDeviceAccess(codeId: string) {
    if (!supabase) return;
    const revokedAt = new Date().toISOString();
    const { data, error } = await supabase.from("vpn_device_access")
      .update({ access_expires_at: revokedAt, updated_at: revokedAt })
      .eq("redeemed_code_id", codeId).select("device_id").maybeSingle();
    if (error) {
      setErrorText("Imeshindikana kusimamisha kifaa: " + error.message);
      return;
    }
    if (!data) {
      setErrorText("Hakuna ruhusa hai iliyopatikana kwa code hii.");
      return;
    }
    const { error: codeError } = await supabase.from("vpn_access_codes")
      .update({ revoked_at: revokedAt }).eq("id", codeId);
    if (codeError) {
      setErrorText("Kifaa kimezuiwa, lakini hali ya code haikuweza kusasishwa: " + codeError.message);
      return;
    }
    setNotice("Ruhusa ya kifaa " + data.device_id + " imeondolewa. App itakatwa kwenye ukaguzi unaofuata wa access policy.");
    await loadData();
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
          <button className={view === "ssh" ? "nav-item active" : "nav-item"} onClick={() => setView("ssh")}><Icon name="ssh" /> SSH Manager</button>
          <button className={view === "sessions" ? "nav-item active" : "nav-item"} onClick={() => setView("sessions")}><Icon name="device" /> Connected devices <span className="nav-count">{activeSessions.length}</span></button>
          <button className={view === "access" ? "nav-item active" : "nav-item"} onClick={() => setView("access")}><Icon name="lock" /> Access control</button>
          <button className={view === "hub" ? "nav-item active" : "nav-item"} onClick={() => setView("hub")}><Icon name="film" /> ETUZA HUB</button>
          <button className={view === "ai" ? "nav-item active" : "nav-item"} onClick={() => setView("ai")}><Icon name="ai" /> ETUZA AI</button>
        </nav>
        <div className="sidebar-bottom">
          <div className="secure-box"><div className="secure-icon"><Icon name="shield" /></div><div><b>Protected access</b><span>Admin session active</span></div><i /></div>
          <button className="nav-item logout-item" onClick={signOut} disabled={busy}><Icon name="logout" /> Sign out</button>
          <div className="side-version">ETUZA TUNNEL PLUS <span>ADMIN CONSOLE</span></div>
        </div>
      </aside>
      <main className="main-area">
        <header className="topbar">
          <div className="crumb"><span>ETUZA</span><b>/</b>{view === "overview" ? "Overview" : view === "servers" ? "Server profiles" : view === "ssh" ? "SSH Manager" : view === "sessions" ? "Connected devices" : view === "access" ? "Access control" : view === "hub" ? "ETUZA HUB" : "ETUZA AI"}</div>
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
              <section className="access-overview panel">
                <div><div className="eyebrow">SERVER CONNECTION PROTECTION</div><h2>Per-server Access Code Gate</h2><p>{profiles.filter((profile) => profile.access_code_required).length} server(s) zinahitaji code; kila server ina ruhusa na muda wake tofauti.</p></div>
                <div className="access-overview-action"><span className="pill enabled">{profiles.filter((profile) => profile.access_code_required).length} GATES ON</span><button className="secondary-btn" onClick={() => setView("access")}>Manage access <Icon name="arrow" /></button></div>
              </section>
              <section className="panel">
                <div className="panel-head"><div><h2>Recent connections</h2><p>Vifaa vilivyoonekana kwenye VPN sessions</p></div><button className="text-btn" onClick={() => setView("sessions")}>View all <Icon name="arrow" /></button></div>
                <SessionTable sessions={sessions.slice(0, 6)} profiles={profiles} />
              </section>
              <section className="panel quick-panel">
                <div><div className="eyebrow">QUICK ACTION</div><h2>Manage server configurations</h2><p>Ongeza au badilisha DNSTT + SSH, Slipstream + SSH, na Slow DNS + VLESS profiles.</p></div>
                <button className="primary-btn" onClick={() => { setView("servers"); openNewProfile(); }}><Icon name="plus" /> Add server profile</button>
              </section>
            </>
          )}
          {view === "servers" && (
            <>
              <div className="page-heading"><div><div className="eyebrow">TUNNEL CONFIGURATION</div><h1>Server profiles</h1><p>Hifadhi taarifa za DNSTT + SSH, Slipstream + SSH, na Slow DNS + VLESS.</p></div><button className="primary-btn" onClick={openNewProfile}><Icon name="plus" /> Add profile</button></div>
              <div className="profile-summary"><div><span>All profiles</span><b>{profiles.length}</b></div><div><span>Enabled</span><b>{profiles.filter((p) => p.enabled).length}</b></div><div><span>DNSTT + SSH</span><b>{profiles.filter((p) => p.tunnel_type.toLowerCase().includes("dnstt")).length}</b></div><div><span>Slipstream + SSH</span><b>{profiles.filter((p) => p.tunnel_type.toLowerCase().includes("slipstream")).length}</b></div><div><span>Slow DNS + VLESS</span><b>{profiles.filter((p) => p.tunnel_type === "slowdns_vless").length}</b></div></div>
              <Socks5ProxyAdmin />
              {profiles.length === 0 ? <div className="empty-state"><div className="empty-icon"><Icon name="server" /></div><h3>No server profiles yet</h3><p>Ongeza profile yako ya kwanza ya DNSTT + SSH, Slipstream + SSH, au Slow DNS + VLESS.</p><button className="primary-btn" onClick={openNewProfile}><Icon name="plus" /> Add first profile</button></div> : <div className="profile-grid">{profiles.map((profile) => <article className="profile-card" key={profile.id}><div className="profile-card-top"><div className={profile.tunnel_type.toLowerCase().includes("slipstream") ? "protocol-icon purple" : "protocol-icon teal"}>{profileLogoUrl(profile) ? <a href="https://hunter.io/api/logo" target="_blank" rel="noreferrer" aria-label="Logo by Hunter"><img src={profileLogoUrl(profile)!} alt="Halotel" loading="lazy" style={{ width: 38, height: 38, objectFit: "contain" }} /></a> : <Icon name="server" />}</div><span className={profile.enabled ? "pill enabled" : "pill disabled"}>{profile.enabled ? "Enabled" : "Disabled"}</span></div><div className="profile-type">{profile.tunnel_type === "dnstt_ssh" ? "DNSTT + SSH" : profile.tunnel_type === "slipstream_ssh" ? "Slipstream + SSH" : profile.tunnel_type === "slowdns_vless" ? "Slow DNS + VLESS" : profile.tunnel_type}</div><h3>{profile.name}</h3><div className="host-line"><Icon name="globe" />{profile.host}:{profile.port}</div><div className="profile-details"><div><span>Domain</span><b>{profile.domain || "Not set"}</b></div><div><span>DNS resolver</span><b>{profile.dns_resolver}</b></div>{profile.tunnel_type === "slowdns_vless" ? <><div><span>VLESS port</span><b>{profile.vless_server_port}</b></div><div><span>WebSocket path</span><b>{profile.vless_ws_path}</b></div><div><span>Security</span><b>{profile.vless_tls ? "TLS" : "None"}</b></div></> : <><div><span>SSH username</span><b>{profile.ssh_username || "Not set"}</b></div><div><span>SSH port</span><b>{profile.ssh_port || 22}</b></div></>}</div><div className="server-gate-row"><div><b>Access Code Gate</b><small>25-second connection grace</small></div><label className="gate-toggle"><input type="checkbox" checked={Boolean(profile.access_code_required)} disabled={accessBusy || !profile.enabled} onChange={(e) => void handleServerGateChange(profile.id, e.target.checked)} /><span className="gate-toggle-track"><i /></span><b>{profile.access_code_required ? "ON" : "OFF"}</b></label></div><div className="profile-card-actions"><button className="secondary-btn small" onClick={() => openEditProfile(profile)}><Icon name="edit" /> Edit</button><button className="danger-btn small" onClick={() => void deleteProfile(profile)}><Icon name="trash" /> Delete</button></div></article>)}</div>}
            </>
          )}
          {view === "access" && (
            <>
              <div className="page-heading"><div><div className="eyebrow">SERVER-SCOPED AUTHORIZATION</div><h1>Access control</h1><p>Kila server ina toggle yake. Gate ikiwashwa, kifaa kitaunganishwa kwa sekunde 25 tu kabla ya kuombwa code.</p></div><button className="secondary-btn" onClick={() => void loadData()} disabled={loadingData}><Icon name="refresh" /> Refresh</button></div>
              <section className="panel access-gate-panel">
                <div className="access-gate-heading"><div><div className="eyebrow">INDEPENDENT SERVER GATES</div><h2>Server protection switches</h2><p>Kuzima au kuwasha gate ya server moja hakuathiri server nyingine. Ruhusa iliyotolewa inaendelea hadi muda wake uishe hata toggle ikibadilishwa.</p></div></div>
                <div className="access-code-list">
                  {profiles.map((profile) => <div className="access-code-row" key={profile.id}>
                    <div><b>{profile.name}</b><span>{profile.host}:{profile.port} · {profile.tunnel_type === "slipstream_ssh" ? "Slipstream + SSH" : profile.tunnel_type === "slowdns_vless" ? "Slow DNS + VLESS" : "DNSTT + SSH"}</span><small>Grace period: 25 seconds · {profile.access_code_required ? "Code required" : "Open access"}</small></div>
                    <label className="gate-toggle" aria-label={"Access code gate for " + profile.name}>
                      <input type="checkbox" checked={Boolean(profile.access_code_required)} disabled={accessBusy || !profile.enabled} onChange={(e) => void handleServerGateChange(profile.id, e.target.checked)} />
                      <span className="gate-toggle-track"><i /></span><b>{profile.access_code_required ? "ON" : "OFF"}</b>
                    </label>
                  </div>)}
                  {!profiles.length && <div className="table-empty"><b>Hakuna server bado</b><span>Ongeza server profile kwanza ili kuweka access gate yake.</span></div>}
                </div>
              </section>
              <div className="access-columns">
                <section className="panel access-create-panel">
                  <div className="eyebrow">ISSUE SERVER AUTHORIZATION</div><h2>Generate one-time code</h2><p>Code itafungua server moja tu na kifaa kimoja tu. Ikikubaliwa mara ya kwanza inakuwa USED moja kwa moja.</p>
                  <label className="access-field">Server profile
                    <select value={selectedAccessServerId || profiles[0]?.id || ""} onChange={(e) => setSelectedAccessServerId(e.target.value)}>
                      {profiles.map((profile) => <option key={profile.id} value={profile.id}>{profile.name}{profile.access_code_required ? " · Gate ON" : " · Gate OFF"}</option>)}
                    </select>
                  </label>
                  <label className="access-field">Access duration
                    <select value={codeDuration} onChange={(e) => setCodeDuration(e.target.value)}>
                      <option value="900">15 minutes</option><option value="1800">30 minutes</option><option value="3600">1 hour</option><option value="21600">6 hours</option><option value="86400">24 hours</option><option value="604800">WEEK</option><option value="302400">SIKU TATU + MASAA 12</option><option value="2592000">MWEZI</option>
                    </select>
                  </label>
                  {!selectedCodeServer?.access_code_required && <small className="muted">Washa gate ya server uliyochagua kwanza ili uweze kutengeneza code.</small>}
                  <button className="primary-btn" onClick={() => void createAccessCode()} disabled={accessBusy || !selectedCodeServer?.access_code_required}><Icon name="plus" /> {accessBusy ? "Generating…" : "Generate code"}</button>
                  {generatedCode && <div className="generated-code"><span>NEW CODE — COPY IT NOW</span><strong>{generatedCode}</strong><button className="secondary-btn small" onClick={() => void copyGeneratedCode()}><Icon name="check" /> Copy code</button><small>Code itaweza kutumika mara moja tu kwa server uliyochagua. Baada ya redemption haitatumika tena.</small></div>}
                </section>
                <section className="panel access-codes-panel">
                  <div className="panel-head"><div><h2>Recent access codes</h2><p>Code zimefungwa kwa server na hazionyeshi plaintext baada ya kutengenezwa.</p></div></div>
                  {accessCodes.length === 0 ? <div className="table-empty"><b>No access codes yet</b><span>Codes utakazotengeneza zitaonekana hapa.</span></div> : <div className="access-code-list">{accessCodes.map((code) => {
                    const state = code.revoked_at ? "Revoked" : code.used_at ? "Used" : new Date(code.redeem_by).getTime() <= Date.now() ? "Expired" : "Ready";
                    const serverName = profiles.find((profile) => profile.id === code.server_profile_id)?.name || "Unknown server";
                    const minutes = code.duration_seconds / 60;
                    const hours = code.duration_seconds / 3600;
                    const durationLabel = minutes < 60 ? minutes + " minute access" : hours >= 24 ? (hours / 24) + " day access" : hours + " hour access";
                    return <div className="access-code-row" key={code.id}>
                      <div><b>{serverName} · {durationLabel}</b><span>Created {dateLabel(code.created_at)} · Redeem by {dateLabel(code.redeem_by)}</span>{code.used_device_id && <small>Bound device: {code.used_device_id}</small>}</div>
                      <div className="access-code-state"><span className={"pill " + (state === "Ready" ? "enabled" : "disabled")}>{state}</span>{state === "Ready" && <button className="danger-btn small" onClick={() => void revokeAccessCode(code.id)}>Revoke code</button>}{state === "Used" && <button className="danger-btn small" onClick={() => void revokeDeviceAccess(code.id)}>Revoke device</button>}</div>
                    </div>;
                  })}</div>}
                </section>
              </div>
            </>
          )}
          {view === "sessions" && (
            <>
              <div className="page-heading"><div><div className="eyebrow">LIVE DEVICE ACTIVITY</div><h1>Connected devices</h1><p>Sessions zilizorekodiwa na VPN app.</p></div><button className="secondary-btn" onClick={() => void loadData()} disabled={loadingData}><Icon name="refresh" /> Refresh data</button></div>
              <div className="session-summary"><div><b>{activeSessions.length}</b><span>Currently connected</span></div><div><b>{sessions.length}</b><span>Recent sessions</span></div><div><b>{bytesLabel(sessions.reduce((sum, s) => sum + Number(s.bytes_up || 0) + Number(s.bytes_down || 0), 0))}</b><span>Traffic in loaded sessions</span></div></div>
              <section className="panel"><div className="panel-head"><div><h2>Device activity</h2><p>Orodha ya sessions 50 za mwisho</p></div></div><SessionTable sessions={sessions} profiles={profiles} /></section>
            </>
          )}
          {view === "ssh" && <SSHManager />}
          {view === "hub" && <HubAdmin userId={user.id} />}
          {view === "ai" && <AiAdmin user={user} />}
        </div>
      </main>
      {formOpen && (
        <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) { setFormOpen(false); setSshPassword(""); } }}>
          <div className="profile-modal">
            <div className="modal-head"><div><div className="eyebrow">{editing ? "EDIT CONFIGURATION" : "NEW CONFIGURATION"}</div><h2>{editing ? "Edit server profile" : "Add server profile"}</h2></div><button className="icon-btn" onClick={() => { setFormOpen(false); setSshPassword(""); }}><Icon name="close" /></button></div>
            <form onSubmit={saveProfile}>
              <div className="form-grid">
                <label className="wide">Profile name<input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Example: Tanzania Premium 01" required /></label>
                <label className="wide">Tunnel type<select value={form.tunnel_type} onChange={(e) => setForm({
                  ...form,
                  tunnel_type: e.target.value,
                  dns_resolver: e.target.value === "slowdns_vless" ? "auto" : form.dns_resolver,
                  authoritative_mode: e.target.value === "slipstream_ssh" ? false : true,
                })}><option value="dnstt_ssh">DNSTT + SSH</option><option value="slipstream_ssh">Slipstream + SSH</option><option value="slowdns_vless">Slow DNS + VLESS</option></select></label>
                {form.tunnel_type !== "slowdns_vless" && <label className="wide">Server / Host<input value={form.host} onChange={(e) => setForm({ ...form, host: e.target.value })} placeholder="server.example.com or IP address" required /></label>}
                {form.tunnel_type !== "slowdns_vless" && <label>Server port<input type="number" min="1" max="65535" value={form.port} onChange={(e) => setForm({ ...form, port: e.target.value })} required /></label>}
                {form.tunnel_type !== "slowdns_vless" && !(form.tunnel_type === "slipstream_ssh" && form.slipstream_connection_method === "socks") && <label>SSH port<input type="number" min="1" max="65535" value={form.ssh_port} onChange={(e) => setForm({ ...form, ssh_port: e.target.value })} required /></label>}
                <label className="wide">{form.tunnel_type === "slipstream_ssh" ? "Slipstream tunnel domain" : form.tunnel_type === "slowdns_vless" ? "Slow DNS domain (nsDomain)" : "DNSTT tunnel domain"}<input value={form.domain} onChange={(e) => setForm({ ...form, domain: e.target.value })} placeholder="tunnel.example.com" required={form.tunnel_type === "slowdns_vless"} /></label>
                {(form.tunnel_type === "dnstt_ssh" || form.tunnel_type === "slowdns_vless") && <label className="wide">DNSTT Public Key<input value={form.public_key} onChange={(e) => setForm({ ...form, public_key: e.target.value })} placeholder="Paste the DNSTT server public key" required={form.tunnel_type === "slowdns_vless"} /></label>}
                <label>DNS transport<select value="udp" disabled><option value="udp">{form.tunnel_type === "slipstream_ssh" ? "QUIC over DNS / UDP" : form.tunnel_type === "slowdns_vless" ? "Slow DNS over DNS / UDP" : "UDP (supported)"}</option></select></label>
                <label>DNS resolver<input value={form.dns_resolver} onChange={(e) => setForm({ ...form, dns_resolver: e.target.value })} placeholder={form.tunnel_type === "slowdns_vless" ? "auto or 8.8.8.8:53" : "8.8.8.8:53"} required={form.tunnel_type === "slowdns_vless"} /></label>
                {form.tunnel_type === "slowdns_vless" && <>
                  <label>VLESS local server port<input type="number" min="1024" max="65535" value={form.vless_server_port} onChange={(e) => setForm({ ...form, vless_server_port: e.target.value })} required /></label>
                  <label className="wide">VLESS UUID<input type="password" autoComplete="new-password" value={vlessUuid} onChange={(e) => { setVlessUuid(e.target.value); setClearVlessUuid(false); }} placeholder={editing?.vless_uuid_configured ? "Blank = keep saved UUID" : "Paste VLESS UUID"} required={!editing?.vless_uuid_configured} /></label>
                  {editing?.vless_uuid_configured && <label className="toggle-row wide"><span><b>Clear saved VLESS UUID</b><small>Remove the encrypted UUID. This profile will stop connecting until a new UUID is saved.</small></span><input type="checkbox" checked={clearVlessUuid} onChange={(e) => setClearVlessUuid(e.target.checked)} /></label>}
                  <label>WebSocket path<input value={form.vless_ws_path} onChange={(e) => setForm({ ...form, vless_ws_path: e.target.value })} placeholder="/vless" required /></label>
                  <label className="toggle-row"><span><b>VLESS TLS</b><small>Enable TLS only when the DNSTT endpoint expects TLS.</small></span><input type="checkbox" checked={form.vless_tls} onChange={(e) => setForm({ ...form, vless_tls: e.target.checked })} /></label>
                  {form.vless_tls && <label className="wide">TLS SNI<input value={form.vless_sni} onChange={(e) => setForm({ ...form, vless_sni: e.target.value })} placeholder="sni.example.com (optional)" /></label>}
                  <small className="wide">The app connects to the VLESS listener through the DNSTT local TCP port. Keep the VLESS address at 127.0.0.1; the server port above must match the exposed VLESS listener.</small>
                </>}
                {form.tunnel_type === "slipstream_ssh" && <>
                  <label className="wide">Connection Method<select value={form.slipstream_connection_method} onChange={(e) => setForm({ ...form, slipstream_connection_method: e.target.value })}><option value="ssh">SSH over Slipstream</option><option value="socks">SOCKS5 over Slipstream</option></select></label>
                  <label>Keep-Alive Interval (ms)<input type="number" min="1" max="65535" value={form.slipstream_keep_alive_interval} onChange={(e) => setForm({ ...form, slipstream_keep_alive_interval: e.target.value })} /></label>
                  <label>QUIC Idle Timeout<select value={form.slipstream_idle_timeout_seconds} onChange={(e) => setForm({ ...form, slipstream_idle_timeout_seconds: e.target.value })}><option value="1800">30 minutes (1800 seconds)</option><option value="0">Never timeout (0)</option></select></label>
                  <small className="wide">0 requests no QUIC idle timeout. The Slipstream endpoint must support this setting for it to take effect.</small>
                  <label>Congestion Control<select value={form.slipstream_congestion_control} onChange={(e) => setForm({ ...form, slipstream_congestion_control: e.target.value })}><option value="bbr">BBR</option><option value="dcubic">DCUBIC</option></select></label>
                </>}
                {form.tunnel_type !== "slowdns_vless" && (form.tunnel_type === "dnstt_ssh" || form.slipstream_connection_method === "ssh") && <>
                  <label>SSH username<input value={form.ssh_username} onChange={(e) => setForm({ ...form, ssh_username: e.target.value })} placeholder="username" /></label>
                  <label>SSH password<input type="password" autoComplete="new-password" value={sshPassword} onChange={(e) => setSshPassword(e.target.value)} placeholder={editing ? "Blank = keep saved password" : "Enter SSH password"} /></label>
                </>}
                {form.tunnel_type === "slipstream_ssh" && form.slipstream_connection_method === "socks" && <>
                  <label>Remote SOCKS5 username<input value={form.slipstream_socks_username} onChange={(e) => setForm({ ...form, slipstream_socks_username: e.target.value })} placeholder="Leave blank for no authentication" /></label>
                  <label>Remote SOCKS5 password<input type="password" autoComplete="new-password" value={slipstreamSocksPassword} onChange={(e) => { setSlipstreamSocksPassword(e.target.value); setClearSlipstreamSocksPassword(false); }} placeholder={editing ? "Blank = keep saved password" : "Optional password"} /></label>
                  {editing && <label className="toggle-row wide"><span><b>Clear saved SOCKS5 password</b><small>Remove the encrypted password and use a no-auth SOCKS5 proxy.</small></span><input type="checkbox" checked={clearSlipstreamSocksPassword} onChange={(e) => setClearSlipstreamSocksPassword(e.target.checked)} /></label>}
                  <small className="wide">The SOCKS5 server must be reachable through the raw Slipstream QUIC stream. Credentials are encrypted before they enter the database.</small>
                </>}
              </div>
                            <div className="security-note"><Icon name="lock" /><span><b>Encrypted credential storage.</b> Password za SSH, SOCKS5 na VLESS UUID zinasimbwa kwa AES-256-GCM kwenye server kabla ya kuhifadhiwa. Ukihariri profile, acha sehemu ya password wazi ili kubakiza password iliyopo.</span></div>
              <div className="toggle-grid">
                <label className="toggle-row"><span><b>{form.tunnel_type === "slipstream_ssh" ? "Authoritative Mode" : "Authoritative mode"}</b><small>{form.tunnel_type === "slipstream_ssh" ? "Use authoritative DNS resolution (--authoritative)" : "Enable authoritative DNS mode"}</small></span><input type="checkbox" checked={form.authoritative_mode} onChange={(e) => setForm({ ...form, authoritative_mode: e.target.checked })} /></label>
                {form.tunnel_type === "slipstream_ssh" && <label className="toggle-row"><span><b>GSO (Generic Segmentation Offload)</b><small>Experimental: current bundled Slipstream engine does not implement GSO yet.</small></span><input type="checkbox" checked={form.slipstream_gso} onChange={(e) => setForm({ ...form, slipstream_gso: e.target.checked })} /></label>}
                <label className="toggle-row"><span><b>Auto-tune</b><small>Allow automatic tunnel tuning</small></span><input type="checkbox" checked={form.auto_tune} onChange={(e) => setForm({ ...form, auto_tune: e.target.checked })} /></label>
                <label className="toggle-row"><span><b>Profile enabled</b><small>Make profile visible to authenticated apps</small></span><input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} /></label>
                <label className="toggle-row"><span><b>Require one-time access code</b><small>After 25 seconds, stop and request a code for this server only</small></span><input type="checkbox" checked={form.access_code_required} onChange={(e) => setForm({ ...form, access_code_required: e.target.checked })} /></label>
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
  return <div className="table-wrap"><table><thead><tr><th>Device</th><th>Server profile</th><th>Traffic</th><th>Last seen</th><th>Status</th></tr></thead><tbody>{sessions.map((session) => <tr key={session.id}><td><div className="device-cell"><div className="device-avatar"><Icon name="device" /></div><div><b>{session.device_label || "Unknown device"}</b><span>{session.device_id || "Unknown ID"}</span></div></div></td><td>{profileName(session.server_profile_id)}</td><td><div className="traffic-cell"><span>↑ {bytesLabel(Number(session.bytes_up || 0))}</span><span>↓ {bytesLabel(Number(session.bytes_down || 0))}</span></div></td><td>{dateLabel(session.last_seen_at || session.connected_at)}</td><td><span className={isSessionOnline(session) ? "status-label on" : "status-label off"}><i />{isSessionOnline(session) ? "Connected" : "Offline"}</span></td></tr>)}</tbody></table></div>;
}