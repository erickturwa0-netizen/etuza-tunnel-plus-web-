import { authenticate, scanPending, supabaseAdmin } from "../lib/socks5-pool.js";
function reply(res,status,body){res.setHeader("Cache-Control","no-store");return res.status(status).json(body);}
export default async function handler(req,res){
  const cronSecret=process.env.CRON_SECRET;
  const supplied=/^Bearer\s+(.+)$/i.exec(req.headers.authorization||"")?.[1];
  const isCron=Boolean(cronSecret&&supplied&&supplied===cronSecret);
  if(!isCron){
    const user=await authenticate(req,true);
    if(!user) return reply(res,401,{error:"Admin or scheduled-job authorization required"});
    if(req.method!=="POST") return reply(res,405,{error:"Use POST"});
  } else if(req.method!=="GET"&&req.method!=="POST") return reply(res,405,{error:"Method not allowed"});
  try {
    const result=await scanPending(isCron?100:100);
    const db=supabaseAdmin();
    const {count}=await db.from("socks5_proxy_pool").select("id",{count:"exact",head:true}).eq("status","checking");
    return reply(res,200,{...result,pending:count||0,checked_at:new Date().toISOString()});
  } catch(error){return reply(res,500,{error:"Scheduled proxy scan failed",detail:String(error?.message||"unknown").slice(0,180)});}
}
