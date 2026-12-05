export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Handle CORS preflight if needed
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
        },
      });
    }

    // Backend AI Proxy Route: /api/ai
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

      // Primary Engine: Gemini
      if (geminiKey) {
        try {
          const text = await callGemini({
            apiKey: geminiKey,
            prompt,
            systemInstruction,
            responseSchema,
            temperature,
          });
          if (text) {
            return jsonResponse({ text, provider: "gemini" }, 200);
          }
          errors.push("Gemini returned an empty response.");
        } catch (err) {
          errors.push(`Gemini: ${err.message || String(err)}`);
        }
      }

      // Fallback Engine: Groq
      if (groqKey) {
        try {
          const text = await callGroq({
            apiKey: groqKey,
            prompt,
            systemInstruction,
            expectJson: Boolean(responseSchema),
            temperature,
          });
          if (text) {
            return jsonResponse({ text, provider: "groq" }, 200);
          }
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

    // Serve static frontend files (index.html, etc.)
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

async function callGemini({
  apiKey,
  prompt,
  systemInstruction,
  responseSchema,
  temperature,
}) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(
    apiKey
  )}`;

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

  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error?.message || `HTTP ${res.status}`);
  }

  return data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
}

async function callGroq({
  apiKey,
  prompt,
  systemInstruction,
  expectJson,
  temperature,
}) {
  const messages = [];
  const sysParts = [];
  if (systemInstruction) sysParts.push(systemInstruction);
  if (expectJson) {
    sysParts.push("Respond strictly with valid JSON only. Do not include markdown fences or extra prose.");
  }
  if (sysParts.length > 0) {
    messages.push({ role: "system", content: sysParts.join("\n\n") });
  }
  messages.push({ role: "user", content: prompt });

  const body = {
    model: "llama-3.3-70b-versatile",
    messages,
    temperature,
  };

  if (expectJson) {
    body.response_format = { type: "json_object" };
  }

  const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error?.message || `HTTP ${res.status}`);
  }

  return data?.choices?.[0]?.message?.content || "";
}
