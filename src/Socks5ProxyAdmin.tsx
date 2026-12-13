import { useCallback, useEffect, useMemo, useState } from "react";
import { supabase } from "./lib/supabase";

type ProxyRow = {
  id:string; host:string; port:number; status:"checking"|"alive"|"unhealthy"|"removed";
  latency_ms:number|null; last_checked_at:string|null; last_success_at:string|null;
  first_failed_at:string|null; consecutive_failures:number; failure_reason:string|null;
  created_at:string;
};
const dateText=(v:string|null)=>v?new Date(v).toLocaleString():"—";
export default function Socks5ProxyAdmin(){
  const [rows,setRows]=useState<ProxyRow[]>([]);
  const [file,setFile]=useState<File|null>(null);
  const [pasteText,setPasteText]=useState("");
  const [loading,setLoading]=useState(true);
  const [busy,setBusy]=useState(false);
  const [notice,setNotice]=useState("");
  const [error,setError]=useState("");
  const [invalid,setInvalid]=useState<Array<{line:number;reason:string}>>([]);
  const counts=useMemo(()=>({
    alive:rows.filter(x=>x.status==="alive").length,
    checking:rows.filter(x=>x.status==="checking").length,
    unhealthy:rows.filter(x=>x.status==="unhealthy").length,
    removed:rows.filter(x=>x.status==="removed").length,
  }),[rows]);
  const request=useCallback(async(path:string,body?:unknown)=>{
    if(!supabase) throw new Error("Supabase haijaunganishwa");
    const {data}=await supabase.auth.getSession();
    const token=data.session?.access_token;
    if(!token) throw new Error("Admin session imeisha. Ingia tena.");
    const response=await fetch(path,{method:body?"POST":"GET",headers:{"Content-Type":"application/json",Authorization:"Bearer "+token},body:body?JSON.stringify(body):undefined});
    const json=await response.json().catch(()=>({error:"Server response si sahihi"}));
    if(!response.ok) throw new Error(json.error||"Ombi limeshindwa");
    return json;
  },[]);
  const load=useCallback(async()=>{
    setLoading(true);setError("");
    try{const data=await request("/api/socks5-proxy-pool?admin=1");setRows(data.items||[]);}
    catch(e){setError(e instanceof Error?e.message:"Imeshindikana kupakia proxy pool");}
    finally{setLoading(false);}
  },[request]);
  useEffect(()=>{void load();},[load]);
  async function upload(event:React.FormEvent<HTMLFormElement>){
    event.preventDefault();if(!file&&!pasteText.trim())return;
    setBusy(true);setError("");setNotice("");setInvalid([]);
    try{
      const text=file?await file.text():pasteText;
      const data=await request("/api/socks5-proxy-pool",{text,fileName:file?.name||"pasted-proxies.txt"});
      setInvalid(data.invalid||[]);
      setNotice("Imeingiza "+data.imported+" proxy. Zilizochunguzwa sasa hivi: "+(data.scan?.scanned||0)+". Zilizobaki zitaendelea kuchunguzwa na ratiba.");
      setFile(null);setPasteText("");
      const input=document.getElementById("socks5-proxy-file") as HTMLInputElement|null;if(input)input.value="";
      await load();
    }catch(e){setError(e instanceof Error?e.message:"Upload imeshindwa");}
    finally{setBusy(false);}
  }
  async function removeProxy(id:string){
    if(!window.confirm("Uondoe proxy hii kwenye pool?"))return;
    setBusy(true);setError("");setNotice("");
    try{await request("/api/socks5-proxy-pool",{action:"remove",id});setNotice("Proxy imeondolewa kwenye pool.");await load();}
    catch(e){setError(e instanceof Error?e.message:"Imeshindikana kuondoa proxy");}
    finally{setBusy(false);}
  }
  async function rescan(){
    setBusy(true);setError("");setNotice("");
    try{const data=await request("/api/socks5-proxy-scan",{action:"rescan"});setNotice("Scan imekamilika: "+data.scanned+" proxy zimechunguzwa.");await load();}
    catch(e){setError(e instanceof Error?e.message:"Scan imeshindwa");}
    finally{setBusy(false);}
  }
  const label=(status:string)=>status==="alive"?"ALIVE":status==="checking"?"CHECKING":status==="unhealthy"?"UNHEALTHY":"REMOVED";
  return <section className="proxy-admin">
    <div className="page-heading"><div><div className="eyebrow">UPSTREAM PROXY MANAGEMENT</div><h1>SOCKS5 Proxy Pool</h1><p>Upload TXT, kagua proxies, na dhibiti fallback ya ETUZA TUNNEL PLUS.</p></div><button className="secondary-btn" onClick={()=>void rescan()} disabled={busy}><span>↻</span> Scan now</button></div>
    <div className="proxy-stat-grid">
      <div className="proxy-stat alive"><b>{counts.alive}</b><span>Alive · fallback</span></div>
      <div className="proxy-stat"><b>{counts.checking}</b><span>Checking</span></div>
      <div className="proxy-stat warn"><b>{counts.unhealthy}</b><span>Unhealthy</span></div>
      <div className="proxy-stat"><b>{counts.removed}</b><span>Removed</span></div>
    </div>
    <form className="panel proxy-upload" onSubmit={upload}>
      <div><div className="eyebrow">IMPORT PROXY LIST</div><h2>Upload TXT file</h2><p>Proxy moja kwa kila mstari. Inakubali host:port, socks5://host:port na socks5://user:pass@host:port. Mistari ya # au // itapuuzwa.</p></div>
      <div className="proxy-upload-row"><input id="socks5-proxy-file" type="file" accept=".txt,text/plain" onChange={e=>setFile(e.target.files?.[0]||null)}/><button className="primary-btn" disabled={(!file&&!pasteText.trim())||busy}>{busy?"Processing…":"Upload & scan"}</button></div>
      <div className="proxy-paste-block"><label htmlFor="socks5-proxy-paste">Au paste proxy list hapa (IP:PORT moja kwa kila mstari)</label><textarea id="socks5-proxy-paste" className="proxy-paste-area" value={pasteText} onChange={e=>setPasteText(e.target.value)} placeholder={"1.52.222.176:1080\n45.185.119.47:1080\n45.228.234.194:1080\n..."} rows={9} spellCheck={false}/><small>Unaweza kubandika orodha ndefu. Mistari isiyo sahihi itaonyeshwa kwenye Invalid lines; duplicate zitaondolewa. Kisha bonyeza Upload &amp; scan.</small></div>
      <small>Limit: 500 KB / 1000 lines. Credentials huhifadhiwa zikiwa encrypted.</small>
    </form>
    {notice&&<div className="alert success">{notice}</div>}
    {error&&<div className="alert error">{error}</div>}
    {invalid.length>0&&<section className="panel"><div className="panel-head"><div><h2>Invalid lines</h2><p>Mistari hii haikuingizwa.</p></div></div><div className="proxy-invalid-list">{invalid.slice(0,30).map(x=><div key={x.line}>Line {x.line}: {x.reason}</div>)}</div></section>}
    <section className="panel">
      <div className="panel-head"><div><h2>Proxy inventory</h2><p>Alive proxies pekee ndizo zinazotolewa kwa app kama fallback.</p></div><span className="proxy-refresh-label">{loading?"Loading…":rows.length+" records"}</span></div>
      {loading?<div className="table-empty">Inapakia proxy pool…</div>:rows.length===0?<div className="table-empty"><b>Hakuna proxy bado</b><span>Upload TXT file ili kuanza.</span></div>:<div className="proxy-table-wrap"><table className="proxy-table"><thead><tr><th>Proxy</th><th>Status</th><th>Latency</th><th>Failures</th><th>Last checked</th><th>Last success</th><th>Action</th></tr></thead><tbody>{rows.map(row=><tr key={row.id}><td><b>{row.host}:{row.port}</b>{row.failure_reason&&<small>{row.failure_reason}</small>}</td><td><span className={"proxy-status "+row.status}>{label(row.status)}</span></td><td>{row.latency_ms==null?"—":row.latency_ms+" ms"}</td><td>{row.consecutive_failures}</td><td>{dateText(row.last_checked_at)}</td><td>{dateText(row.last_success_at)}</td><td><button className="danger-btn small" disabled={busy||row.status==="removed"} onClick={()=>void removeProxy(row.id)}>Remove</button></td></tr>)}</tbody></table></div>}
    </section>
    <div className="proxy-policy-note"><b>Lifecycle policy</b><span>Scanning hufanyika kila dakika 15. Proxy ikishindwa, inaondolewa mara moja kwenye fallback pool. Ikishindwa mfululizo kwa saa 72, status yake inakuwa Removed. Ikipona kabla ya hapo, inarudi Alive na failure counter inarudi sifuri.</span></div>
  </section>;
}
