import { createClient } from "@supabase/supabase-js";

function reply(res, status, body) {
  res.setHeader("Cache-Control", "no-store, private");
  res.setHeader("Vary", "Authorization");
  return res.status(status).json(body);
}

async function authenticate(req) {
  const match = /^Bearer\\s+(.+)$/i.exec(req.headers.authorization || "");
  if (!match) return { error: "Sign in required", status: 401 };
  const url = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL;
  const key = process.env.VITE_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY;
  if (!url || !key) return { error: "Supabase configuration is missing", status: 503 };
  const client = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: "Bearer " + match[1] } },
  });
  const { data, error } = await client.auth.getUser(match[1]);
  if (error || !data.user) return { error: "Session is invalid or expired", status: 401 };
  if (data.user.app_metadata?.role !== "admin") return { error: "ETUZA AI Admin access inahitajika.", status: 403 };
  return { client, user: data.user };
}

function safeText(value, max) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function containsSecret(value) {
  return /(password|passcode|otp|one.time.code|session[_ -]?key|api[_ -]?key|secret|private[_ -]?key)\\s*[:=]/i.test(value) ||
    /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/i.test(value);
}

export default async function handler(req, res) {
  if (req.method === "OPTIONS") {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
    return res.status(204).end();
  }
  if (!["GET", "POST"].includes(req.method || "")) {
    res.setHeader("Allow", "GET, POST, OPTIONS");
    return reply(res, 405, { error: "Method not allowed" });
  }
  const auth = await authenticate(req);
  if (auth.error) return reply(res, auth.status, { error: auth.error });
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const action = String(req.method === "GET" ? req.query?.action || "list" : body.action || "list");

  if (action === "list") {
    const { data, error } = await auth.client.from("ai_memories")
      .select("id,category,title,content,tags,source,importance,pinned,created_at,updated_at")
      .eq("owner_id", auth.user.id).is("archived_at", null)
      .order("pinned", { ascending: false }).order("importance", { ascending: false })
      .order("updated_at", { ascending: false }).limit(100);
    if (error) return reply(res, 503, { error: "Imeshindikana kusoma ETUZA AI memory." });
    return reply(res, 200, { ok: true, memories: data || [] });
  }

  if (action === "search") {
    const query = safeText(body.query || req.query?.query, 300);
    if (!query) return reply(res, 400, { error: "Weka maneno ya kutafuta memory." });
    let result = await auth.client.from("ai_memories")
      .select("id,category,title,content,tags,importance,pinned,updated_at")
      .eq("owner_id", auth.user.id).is("archived_at", null)
      .textSearch("search_document", query, { type: "websearch", config: "simple" })
      .order("importance", { ascending: false }).limit(12);
    if (result.error) {
      result = await auth.client.from("ai_memories")
        .select("id,category,title,content,tags,importance,pinned,updated_at")
        .eq("owner_id", auth.user.id).is("archived_at", null)
        .order("updated_at", { ascending: false }).limit(8);
    }
    return reply(res, 200, { ok: true, memories: result.data || [] });
  }

  if (action === "save") {
    const title = safeText(body.title, 240);
    const content = safeText(body.content, 20000);
    const category = ["preference", "decision", "project_state", "instruction", "general"].includes(body.category)
      ? body.category : "general";
    if (!title || !content) return reply(res, 400, { error: "Memory inahitaji title na content." });
    if (containsSecret(title + "\\n" + content)) {
      return reply(res, 400, { error: "Usihifadhi password, OTP, API key, session token au private key kwenye memory." });
    }
    const tags = Array.isArray(body.tags)
      ? body.tags.filter(value => typeof value === "string").map(value => value.trim().slice(0, 40)).filter(Boolean).slice(0, 12)
      : [];
    const importance = Math.max(1, Math.min(5, Math.floor(Number(body.importance) || 3)));
    const values = {
      owner_id: auth.user.id, category, title, content, tags,
      source: ["chat", "user", "project", "import"].includes(body.source) ? body.source : "chat",
      importance, pinned: body.pinned === true, updated_at: new Date().toISOString(),
    };
    let query;
    if (typeof body.id === "string" && /^[0-9a-f-]{36}$/i.test(body.id)) {
      query = await auth.client.from("ai_memories").update(values).eq("id", body.id).eq("owner_id", auth.user.id)
        .select("id,category,title,content,tags,importance,pinned,updated_at").single();
    } else {
      const existing = await auth.client.from("ai_memories").select("id")
        .eq("owner_id", auth.user.id).eq("category", category).eq("title", title).is("archived_at", null)
        .limit(1).maybeSingle();
      if (existing.data?.id) {
        query = await auth.client.from("ai_memories").update(values).eq("id", existing.data.id)
          .select("id,category,title,content,tags,importance,pinned,updated_at").single();
      } else {
        query = await auth.client.from("ai_memories").insert(values)
          .select("id,category,title,content,tags,importance,pinned,updated_at").single();
      }
    }
    if (query.error) return reply(res, 503, { error: "Memory haijahifadhiwa." });
    return reply(res, 200, { ok: true, memory: query.data });
  }

  if (action === "archive") {
    const id = safeText(body.id, 36);
    if (!/^[0-9a-f-]{36}$/i.test(id)) return reply(res, 400, { error: "Memory ID si sahihi." });
    const { error } = await auth.client.from("ai_memories")
      .update({ archived_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq("id", id).eq("owner_id", auth.user.id);
    if (error) return reply(res, 503, { error: "Memory haijawekwa kwenye archive." });
    return reply(res, 200, { ok: true, archived: true });
  }

  return reply(res, 400, { error: "Memory action haijulikani." });
}
