// FUTO PET-PRO Worker
// Routes: POST /api/ai  -> Gemini (primary) with Groq fallback
// Everything else        -> static files from /public (ASSETS binding)

// Model lists are tried in order. If a model is retired or unavailable,
// the Worker automatically moves to the next one.
// You can also override the first choice without editing code by adding
// GEMINI_MODEL / GROQ_MODEL as variables in Cloudflare.
const GEMINI_MODELS = [
  "gemini-3.5-flash-lite",
  "gemini-3.5-flash",
  "gemini-flash-latest",
  "gemini-flash-lite-latest",
];

const GROQ_PREFERRED_MODELS = [
  "llama-3.3-70b-versatile",
  "openai/gpt-oss-120b",
  "openai/gpt-oss-20b",
  "llama-3.1-8b-instant",
];

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (url.pathname === "/api/ai") {
      if (request.method !== "POST") {
        return jsonResponse({ error: "Method not allowed. Use POST." }, 405);
      }

      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ error: "Invalid JSON request body." }, 400);
      }

      const prompt = String(body?.prompt || "").trim();
      const systemInstruction = String(body?.systemInstruction || "").trim();
      const responseSchema = body?.responseSchema || null;
      const temperature =
        typeof body?.temperature === "number" ? body.temperature : 0.45;

      if (!prompt) {
        return jsonResponse({ error: "Prompt is required." }, 400);
      }

      const geminiKey = (env.GEMINI_API_KEY || "").trim();
      const groqKey = (env.GROQ_API_KEY || "").trim();

      if (!geminiKey && !groqKey) {
        return jsonResponse(
          {
            error:
              "Neither GEMINI_API_KEY nor GROQ_API_KEY is configured in Cloudflare Variables and Secrets.",
          },
          500
        );
      }

      const errors = [];

      // Primary: Gemini
      if (geminiKey) {
        try {
          const text = await callGemini({
            apiKey: geminiKey,
            preferredModel: (env.GEMINI_MODEL || "").trim(),
            prompt,
            systemInstruction,
            responseSchema,
            temperature,
          });
          if (text) return jsonResponse({ text, provider: "gemini" }, 200);
          errors.push("Gemini returned an empty response.");
        } catch (err) {
          errors.push(`Gemini: ${err.message || String(err)}`);
        }
      }

      // Fallback: Groq
      if (groqKey) {
        try {
          const text = await callGroq({
            apiKey: groqKey,
            preferredModel: (env.GROQ_MODEL || "").trim(),
            prompt,
            systemInstruction,
            expectJson: Boolean(responseSchema),
            temperature,
          });
          if (text) return jsonResponse({ text, provider: "groq" }, 200);
          errors.push("Groq returned an empty response.");
        } catch (err) {
          errors.push(`Groq: ${err.message || String(err)}`);
        }
      }

      return jsonResponse(
        { error: `All AI providers failed. ${errors.join(" | ")}` },
        502
      );
    }

    // Static frontend (public/index.html)
    if (env.ASSETS && typeof env.ASSETS.fetch === "function") {
      return env.ASSETS.fetch(request);
    }

    return new Response("Not found", { status: 404 });
  },
};

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
    },
  });
}

// True when the error means "this model can't be used", so trying
// another model might work. Auth/quota errors are not retried.
function isModelProblem(status, message) {
  const m = String(message || "").toLowerCase();
  return (
    status === 404 ||
    m.includes("no longer available") ||
    m.includes("not found") ||
    m.includes("does not exist") ||
    m.includes("do not have access") ||
    m.includes("decommissioned") ||
    m.includes("not supported") ||
    m.includes("deprecated")
  );
}

// ---------------------------------------------------------------------------
// Gemini
// ---------------------------------------------------------------------------
async function callGemini({
  apiKey,
  preferredModel,
  prompt,
  systemInstruction,
  responseSchema,
  temperature,
}) {
  const generationConfig = { temperature };
  if (responseSchema) {
    generationConfig.responseMimeType = "application/json";
    generationConfig.responseSchema = responseSchema;
  }

  const payload = {
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    generationConfig,
  };
  if (systemInstruction) {
    payload.systemInstruction = { parts: [{ text: systemInstruction }] };
  }

  const models = [preferredModel, ...GEMINI_MODELS].filter(
    (m, i, arr) => m && arr.indexOf(m) === i
  );

  let lastError = "No Gemini model could be used.";

  for (const model of models) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      model
    )}:generateContent`;

    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify(payload),
    });

    const data = await res.json().catch(() => ({}));

    if (!res.ok) {
      const message = data?.error?.message || `HTTP ${res.status}`;
      lastError = `[${model}] ${message}`;
      if (isModelProblem(res.status, message)) continue; // try next model
      throw new Error(lastError);
    }

    // Join all visible text parts (skip any "thought" parts)
    const parts = data?.candidates?.[0]?.content?.parts || [];
    const text = parts
      .filter((p) => typeof p?.text === "string" && !p.thought)
      .map((p) => p.text)
      .join("");

    if (text) return text;
    lastError = `[${model}] Empty response.`;
  }

  throw new Error(lastError);
}

// ---------------------------------------------------------------------------
// Groq
// ---------------------------------------------------------------------------
async function listGroqChatModels(apiKey) {
  try {
    const res = await fetch("https://api.groq.com/openai/v1/models", {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    if (!res.ok) return [];
    const data = await res.json();
    const skip = /whisper|guard|tts|orpheus|embed|playground|distil-whisper/i;
    return (data?.data || [])
      .filter((m) => m?.id && m.active !== false && !skip.test(m.id))
      .map((m) => m.id);
  } catch {
    return [];
  }
}

async function callGroq({
  apiKey,
  preferredModel,
  prompt,
  systemInstruction,
  expectJson,
  temperature,
}) {
  const messages = [];
  const sysParts = [];
  if (systemInstruction) sysParts.push(systemInstruction);
  if (expectJson) {
    sysParts.push(
      "Respond strictly with valid JSON only. Do not include markdown fences or extra prose."
    );
  }
  if (sysParts.length > 0) {
    messages.push({ role: "system", content: sysParts.join("\n\n") });
  }
  messages.push({ role: "user", content: prompt });

  // Start with preferred names, then discover what this account can use.
  let models = [preferredModel, ...GROQ_PREFERRED_MODELS].filter(
    (m, i, arr) => m && arr.indexOf(m) === i
  );

  let lastError = "No Groq model could be used.";
  let discovered = false;
  const tried = new Set();

  while (models.length > 0) {
    const model = models.shift();
    if (tried.has(model)) continue;
    tried.add(model);

    const body = { model, messages, temperature };
    if (expectJson) body.response_format = { type: "json_object" };

    const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
    });

    const data = await res.json().catch(() => ({}));

    if (res.ok) {
      const text = data?.choices?.[0]?.message?.content || "";
      if (text) return text;
      lastError = `[${model}] Empty response.`;
    } else {
      const message = data?.error?.message || `HTTP ${res.status}`;
      lastError = `[${model}] ${message}`;
      if (!isModelProblem(res.status, message)) throw new Error(lastError);
    }

    // Out of preset names: ask Groq which models this account can use.
    if (models.length === 0 && !discovered) {
      discovered = true;
      const available = await listGroqChatModels(apiKey);
      models = available.filter((m) => !tried.has(m)).slice(0, 4);
    }
  }

  throw new Error(lastError);
}
