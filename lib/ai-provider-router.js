const PRIMARY_TASK_PATTERNS = [
  /\b(code|coding|program|programming|debug|debugging|refactor|rust|dart|flutter|sql|api|backend|frontend|deploy|deployment|compile|terminal|shell|command|browser|tool|connector|skill|agent|automation|workflow|research|deep research|latest|today|current|news|sources|citation|citations|web search|browse|internet|math|calculate|calculation|formula|spreadsheet|excel|csv|database|data analysis|statistics|reasoning|pentest|security|cyber|vulnerability|malware)\b/i,
  /\b(tafiti|utafiti|tafuta|habari|leo|sasa|vyanzo|marejeo|uchambuzi wa data|hesabu|kokotoa|programu|msimbo|rekebisha code|tengeneza api|usalama wa mtandao|kiungo|zana|browser|amri)\b/i,
];

/**
 * AimiChat's documented API is a basic chat-completions API.
 * Keep tool, research, code, long-context and high-complexity jobs on ETUZA's
 * configured primary provider; use AimiChat for ordinary conversational work.
 */
export function chooseAutoProvider(prompt) {
  const text = typeof prompt === "string" ? prompt.trim() : "";
  if (text.length > 6500) return "primary";
  if (PRIMARY_TASK_PATTERNS.some((pattern) => pattern.test(text))) return "primary";
  return "aimichat";
}

export async function requestAimiChat({ prompt, apiKey }) {
  if (typeof apiKey !== "string" || !apiKey.trim()) {
    throw new Error("AIMICHAT_NOT_CONFIGURED");
  }
  if (typeof prompt !== "string" || !prompt.trim()) {
    throw new Error("AIMICHAT_EMPTY_PROMPT");
  }

  const response = await fetch("https://aimichat.app/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + apiKey.trim(),
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      messages: [
        {
          role: "system",
          content: "You are ETUZA AI. Answer clearly and directly in the user's language. Do not claim to have used tools, browsed websites, or performed actions unless the prompt contains verified results.",
        },
        { role: "user", content: prompt },
      ],
      stream: false,
      max_tokens: 1800,
      temperature: 0.7,
    }),
    signal: AbortSignal.timeout(50000),
  });

  if (!response.ok) {
    throw new Error("AIMICHAT_HTTP_" + response.status);
  }

  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error("AIMICHAT_INVALID_JSON");
  }

  const content = data?.choices?.[0]?.message?.content;
  const reply = typeof content === "string"
    ? content.trim()
    : Array.isArray(content)
      ? content.map((part) => typeof part?.text === "string" ? part.text : "").join("").trim()
      : typeof data?.reply === "string"
        ? data.reply.trim()
        : "";

  if (!reply) throw new Error("AIMICHAT_EMPTY_REPLY");

  return {
    provider: "aimichat",
    model: typeof data?.model === "string" && data.model ? data.model : "aimichat-1",
    reply,
  };
}
