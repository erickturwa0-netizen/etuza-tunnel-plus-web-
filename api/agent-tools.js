import { Composio } from "@composio/core";
import { createClient } from "@supabase/supabase-js";

function send(res, status, body) {
  res.setHeader("Cache-Control", "no-store, private");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Vary", "Authorization");
  return res.status(status).json(body);
}

function text(value, maxLength = 500) {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

async function authenticate(req) {
  const match = /^Bearer\\s+(.+)$/i.exec(req.headers.authorization || "");
  if (!match) return { error: "Sign in required", status: 401 };

  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const anonKey = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY;
  if (!url || !anonKey) return { error: "Supabase server configuration is missing", status: 503 };

  const token = match[1];
  const client = createClient(url, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { headers: { Authorization: "Bearer " + token } },
  });
  const { data, error } = await client.auth.getUser(token);
  if (error || !data.user) return { error: "Session is invalid or expired", status: 401 };
  return { client, user: data.user };
}

function getComposio() {
  const apiKey = process.env.COMPOSIO_API_KEY;
  if (!apiKey) return null;
  return new Composio({ apiKey, allowTracking: false });
}

async function getSession(composio, user, sessionId) {
  const ownerId = "etuza:" + user.id;
  const session = sessionId
    ? await composio.use(sessionId)
    : await composio.create(ownerId);

  // A client cannot reuse another Supabase user's Composio session.
  const sessionOwner = session?.config?.user_id;
  if (sessionOwner && sessionOwner !== ownerId) {
    const error = new Error("Session ownership mismatch");
    error.statusCode = 403;
    throw error;
  }
  return session;
}

export default async function handler(req, res) {
  if (req.method === "OPTIONS") {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
    return res.status(204).end();
  }
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST, OPTIONS");
    return send(res, 405, { error: "Method not allowed" });
  }

  const auth = await authenticate(req);
  if (auth.error) return send(res, auth.status, { error: auth.error });

  const composio = getComposio();
  if (!composio) {
    return send(res, 503, {
      error: "COMPOSIO_API_KEY haijawekwa kwenye Vercel environment variables.",
      code: "COMPOSIO_NOT_CONFIGURED",
    });
  }

  const body = req.body && typeof req.body === "object" ? req.body : {};
  const action = text(body.action, 40);
  const sessionId = text(body.sessionId, 200);

  try {
    if (action === "create_session") {
      const session = await getSession(composio, auth.user, "");
      return send(res, 200, { success: true, sessionId: session.sessionId });
    }

    const session = await getSession(composio, auth.user, sessionId);
    if (!sessionId) {
      return send(res, 400, { error: "sessionId inahitajika. Anzisha session kwanza." });
    }

    if (action === "search") {
      const query = text(body.query, 500);
      if (query.length < 3) return send(res, 400, { error: "Andika kazi unayotaka zana ifanye." });

      const result = await session.execute("COMPOSIO_SEARCH_TOOLS", {
        queries: [{ use_case: query }],
        session: { generate_id: true },
      });
      if (result.resultType !== "completed") {
        return send(res, 502, { error: result.error || "Composio haikuweza kutafuta tools.", resultType: result.resultType });
      }
      return send(res, 200, { success: true, data: result.data, logId: result.logId || null });
    }

    if (action === "connect") {
      const toolkit = text(body.toolkit, 80).toLowerCase();
      if (!/^[a-z0-9_]+$/.test(toolkit)) return send(res, 400, { error: "Toolkit slug si sahihi." });
      const connection = await session.authorize(toolkit);
      const redirectUrl = text(connection?.redirectUrl, 2048);
      if (!redirectUrl || !/^https:\/\//i.test(redirectUrl)) {
        return send(res, 502, { error: "Composio haikurudisha link salama ya kuunganisha." });
      }
      return send(res, 200, { success: true, toolkit, redirectUrl });
    }

    if (action === "toolkit_status") {
      const toolkit = text(body.toolkit, 80).toLowerCase();
      if (!/^[a-z0-9_]+$/.test(toolkit)) return send(res, 400, { error: "Toolkit slug si sahihi." });
      const result = await session.toolkits({ toolkits: [toolkit] });
      return send(res, 200, { success: true, data: result });
    }

    if (action === "execute") {
      const toolSlug = text(body.toolSlug, 160).toUpperCase();
      if (!/^[A-Z0-9_]{3,160}$/.test(toolSlug)) return send(res, 400, { error: "Tool slug si sahihi." });
      if (body.confirmed !== true) {
        return send(res, 409, { error: "Idhini ya mtumiaji inahitajika kabla ya tool call.", code: "USER_CONFIRMATION_REQUIRED" });
      }
      const args = body.arguments && typeof body.arguments === "object" && !Array.isArray(body.arguments)
        ? body.arguments
        : null;
      if (!args) return send(res, 400, { error: "arguments lazima iwe JSON object." });

      const result = await session.execute(toolSlug, args);
      if (result.resultType !== "completed") {
        return send(res, 502, {
          success: false,
          resultType: result.resultType,
          error: result.error || "Tool haikukamilisha ombi.",
          logId: result.logId || null,
        });
      }
      return send(res, 200, {
        success: true,
        resultType: result.resultType,
        data: result.data,
        logId: result.logId || null,
      });
    }

    return send(res, 400, { error: "Action haijulikani." });
  } catch (error) {
    const status = Number(error?.statusCode) || 500;
    console.error("[agent-tools] request_failed", {
      action,
      message: String(error?.message || "unknown").slice(0, 180),
    });
    return send(res, status, {
      error: status === 403
        ? "Session hii si ya akaunti hii."
        : "Composio tool service haikukamilisha ombi. Kagua connection na ujaribu tena.",
    });
  }
}
