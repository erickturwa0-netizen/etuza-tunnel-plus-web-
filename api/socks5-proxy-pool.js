import { authenticate, decryptSecret, encryptSecret, parseProxyLine, supabaseAdmin, scanPending } from "../lib/socks5-pool.js";

function reply(res,status,body){res.setHeader("Cache-Control","no-store, private");res.setHeader("Vary","Authorization");return res.status(status).json(body);}
export default async function handler(req,res){
  if(req.method==="OPTIONS") return reply(res,204,{});
  const user=await authenticate(req,false);
  if(!user) return reply(res,401,{error:"Sign in required"});
  const isAdmin=user.app_metadata?.role==="admin";
  const db=supabaseAdmin();
  if(req.method==="GET"){
    if(isAdmin && req.query?.admin==="1"){
      const offsetValue=Number(req.query?.offset||0);
      const offset=Number.isSafeInteger(offsetValue)?Math.max(0,Math.min(offsetValue,10000000)):0;
      const {data,error,count}=await db.from("socks5_proxy_pool").select("id,host,port,status,latency_ms,last_checked_at,last_success_at,first_failed_at,consecutive_failures,failure_reason,created_at",{count:"exact"}).order("created_at",{ascending:false}).range(offset,offset+999);
      if(error) return reply(res,500,{error:"Could not load proxy pool"});
      const items=data||[];
      return reply(res,200,{items,total:count||0,offset,hasMore:offset+items.length<(count||0)});
    }
    const {data,error}=await db.from("socks5_proxy_pool").select("id,host,port,username_enc,password_enc,latency_ms").eq("status","alive").order("latency_ms",{ascending:true}).limit(100);
    if(error) return reply(res,503,{error:"Proxy pool is unavailable"});
    try {
      return reply(res,200,{proxies:(data||[]).map(row=>({id:row.id,host:row.host,port:row.port,username:decryptSecret(row.username_enc),password:decryptSecret(row.password_enc),latency_ms:row.latency_ms}))});
    } catch { return reply(res,500,{error:"Proxy credentials could not be read"}); }
  }
  if(req.method==="POST"){
    if(!isAdmin) return reply(res,403,{error:"Admin access required"});
    const action=String(req.body?.action||"");
    if(action==="remove"){
      const id=String(req.body?.id||"");
      if(!/^[0-9a-f-]{36}$/i.test(id)) return reply(res,400,{error:"Proxy ID si sahihi"});
      const {error}=await db.from("socks5_proxy_pool").update({status:"removed",updated_at:new Date().toISOString(),failure_reason:"Removed manually by admin"}).eq("id",id);
      if(error) return reply(res,500,{error:"Could not remove proxy"});
      return reply(res,200,{removed:true});
    }
    if(action==="rescan"){
      try { const result=await scanPending(100); return reply(res,200,result); }
      catch { return reply(res,500,{error:"Proxy scan failed"}); }
    }
    const raw=String(req.body?.text||"");
    if(!raw.trim() || raw.length>500000) return reply(res,400,{error:"TXT file is empty or exceeds 500 KB"});
    const lines=raw.split(/\r?\n/);
    if(lines.length>1000) return reply(res,400,{error:"Maximum 1000 proxy lines per upload"});
    const parsed=[],invalid=[],seen=new Set();
    lines.forEach((line,index)=>{
      if(!line.trim()||line.trim().startsWith("#")||line.trim().startsWith("//")) return;
      try {
        const proxy=parseProxyLine(line);
        if(seen.has(proxy.fingerprint)) return;
        seen.add(proxy.fingerprint); parsed.push({...proxy,line:index+1});
      } catch(error){invalid.push({line:index+1,reason:String(error?.message||"Invalid line")});}
    });
    if(!parsed.length) return reply(res,400,{error:"No valid proxy entries found",invalid});
    const rows=parsed.map(proxy=>({host:proxy.host,port:proxy.port,username_enc:encryptSecret(proxy.username),password_enc:encryptSecret(proxy.password),fingerprint:proxy.fingerprint,status:"checking",latency_ms:null,last_checked_at:null,last_success_at:null,first_failed_at:null,consecutive_failures:0,failure_reason:null,source_file_name:String(req.body?.fileName||"upload.txt").slice(0,160)}));
    const {error}=await db.from("socks5_proxy_pool").upsert(rows,{onConflict:"fingerprint"});
    if(error) return reply(res,500,{error:"Could not save proxy list"});
    let scan={scanned:0,results:[]};
    try { scan=await scanPending(40); } catch { /* scheduled scan will retry pending records */ }
    return reply(res,200,{imported:parsed.length,invalid,duplicates:lines.filter((line,i)=>line.trim()&&!line.trim().startsWith("#")&&!line.trim().startsWith("//")).length-parsed.length-invalid.length,scan,remaining:"Proxy zilizobaki zitaendelea kuchunguzwa na ratiba ya scanner."});
  }
  return reply(res,405,{error:"Method not allowed"});
}
