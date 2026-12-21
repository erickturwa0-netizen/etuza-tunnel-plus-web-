function safeText(value, max) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function containsSecret(value) {
  return /(password|passcode|otp|one.time.code|session[_ -]?key|api[_ -]?key|secret|private[_ -]?key)\\s*[:=]/i.test(value) ||
    /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/i.test(value);
}

export async function handleAgentMemoryAction(client, user, body = {}) {
  if (user?.app_metadata?.role !== "admin") {
    return { status: 403, body: { error: "ETUZA AI Admin access inahitajika." } };
  }
  const action = String(body.action || "list");

  if (action === "list") {
    const { data, error } = await client.from("ai_memories")
      .select("id,category,title,content,tags,source,importance,pinned,created_at,updated_at")
      .eq("owner_id", user.id).is("archived_at", null)
      .order("pinned", { ascending: false }).order("importance", { ascending: false })
      .order("updated_at", { ascending: false }).limit(100);
    if (error) return { status: 503, body: { error: "Imeshindikana kusoma ETUZA AI memory." } };
    return { status: 200, body: { ok: true, memories: data || [] } };
  }

  if (action === "search") {
    const query = safeText(body.query, 300);
    if (!query) return { status: 400, body: { error: "Weka maneno ya kutafuta memory." } };
    let result = await client.from("ai_memories")
      .select("id,category,title,content,tags,importance,pinned,updated_at")
      .eq("owner_id", user.id).is("archived_at", null)
      .textSearch("search_document", query, { type: "websearch", config: "simple" })
      .order("importance", { ascending: false }).limit(12);
    if (result.error) {
      result = await client.from("ai_memories")
        .select("id,category,title,content,tags,importance,pinned,updated_at")
        .eq("owner_id", user.id).is("archived_at", null)
        .order("updated_at", { ascending: false }).limit(8);
    }
    return { status: 200, body: { ok: true, memories: result.data || [] } };
  }

  if (action === "save") {
    const title = safeText(body.title, 240);
    const content = safeText(body.content, 20000);
    const category = ["preference", "decision", "project_state", "instruction", "general"].includes(body.category)
      ? body.category : "general";
    if (!title || !content) return { status: 400, body: { error: "Memory inahitaji title na content." } };
    if (containsSecret(title + "\\n" + content)) {
      return { status: 400, body: { error: "Usihifadhi password, OTP, API key, session token au private key kwenye memory." } };
    }
    const tags = Array.isArray(body.tags)
      ? body.tags.filter(value => typeof value === "string").map(value => value.trim().slice(0, 40)).filter(Boolean).slice(0, 12)
      : [];
    const importance = Math.max(1, Math.min(5, Math.floor(Number(body.importance) || 3)));
    const values = {
      owner_id: user.id, category, title, content, tags,
      source: ["chat", "user", "project", "import"].includes(body.source) ? body.source : "chat",
      importance, pinned: body.pinned === true, updated_at: new Date().toISOString(),
    };
    let result;
    if (typeof body.id === "string" && /^[0-9a-f-]{36}$/i.test(body.id)) {
      result = await client.from("ai_memories").update(values).eq("id", body.id).eq("owner_id", user.id)
        .select("id,category,title,content,tags,importance,pinned,updated_at").single();
    } else {
      const existing = await client.from("ai_memories").select("id")
        .eq("owner_id", user.id).eq("category", category).eq("title", title).is("archived_at", null)
        .limit(1).maybeSingle();
      if (existing.data?.id) {
        result = await client.from("ai_memories").update(values).eq("id", existing.data.id)
          .select("id,category,title,content,tags,importance,pinned,updated_at").single();
      } else {
        result = await client.from("ai_memories").insert(values)
          .select("id,category,title,content,tags,importance,pinned,updated_at").single();
      }
    }
    if (result.error) return { status: 503, body: { error: "Memory haijahifadhiwa." } };
    return { status: 200, body: { ok: true, memory: result.data } };
  }

  if (action === "archive") {
    const id = safeText(body.id, 36);
    if (!/^[0-9a-f-]{36}$/i.test(id)) return { status: 400, body: { error: "Memory ID si sahihi." } };
    const { error } = await client.from("ai_memories")
      .update({ archived_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq("id", id).eq("owner_id", user.id);
    if (error) return { status: 503, body: { error: "Memory haijawekwa kwenye archive." } };
    return { status: 200, body: { ok: true, archived: true } };
  }

  return { status: 400, body: { error: "Memory action haijulikani." } };
}
