```javascript
export async function onRequestPost(context) {
  const corsHeaders = {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*"
  };

  try {
    const { request, env } = context;
    const body = await request.json();

    const prompt = String(body.prompt || "").trim();
    const systemInstruction = String(body.systemInstruction || "").trim();
    const responseSchema = body.responseSchema || null;
    const temperature = typeof body.temperature === "number" ? body.temperature : 0.45;

    if (!prompt) {
      return new Response(JSON.stringify({ error: "Missing prompt." }), {
        status: 400,
        headers: corsHeaders
      });
    }

    const errors = [];

    // =========================================================================
    // 1. PRIMARY ENGINE: GOOGLE GEMINI (env.GEMINI_API_KEY)
    // =========================================================================
    if (env.GEMINI_API_KEY) {
      try {
        const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;
        const geminiPayload = {
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: { temperature }
        };

        if (systemInstruction) {
          geminiPayload.systemInstruction = { parts: [{ text: systemInstruction }] };
        }

        if (responseSchema) {
          geminiPayload.generationConfig.responseMimeType = "application/json";
          geminiPayload.generationConfig.responseSchema = responseSchema;
        }

        const geminiRes = await fetch(geminiUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(geminiPayload)
        });

        if (geminiRes.ok) {
          const geminiData = await geminiRes.json();
          const text = geminiData?.candidates?.[0]?.content?.parts?.[0]?.text;
          if (text) {
            return new Response(JSON.stringify({ text, provider: "gemini" }), {
              status: 200,
              headers: corsHeaders
            });
          }
          errors.push("Gemini returned empty text.");
        } else {
          const errBody = await geminiRes.text();
          errors.push(`Gemini HTTP ${geminiRes.status}: ${errBody.slice(0, 140)}`);
        }
      } catch (e) {
        errors.push(`Gemini fetch error: ${e.message}`);
      }
    } else {
      errors.push("GEMINI_API_KEY not set in Cloudflare.");
    }

    // =========================================================================
    // 2. AUTOMATIC FAILOVER ENGINE: GROQ (env.GROQ_API_KEY)
    // =========================================================================
    if (env.GROQ_API_KEY) {
      try {
        const messages = [];
        const jsonGuard = responseSchema
          ? "\nCRITICAL: Respond with ONLY valid raw JSON. Do not include markdown fences or conversational text."
          : "";

        if (systemInstruction || jsonGuard) {
          messages.push({
            role: "system",
            content: `${systemInstruction}${jsonGuard}`.trim()
          });
        }
        messages.push({ role: "user", content: prompt });

        const groqPayload = {
          model: "llama-3.3-70b-versatile",
          messages,
          temperature
        };

        if (responseSchema && responseSchema.type === "OBJECT") {
          groqPayload.response_format = { type: "json_object" };
        }

        const groqRes = await fetch("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${env.GROQ_API_KEY}`
          },
          body: JSON.stringify(groqPayload)
        });

        if (groqRes.ok) {
          const groqData = await groqRes.json();
          const text = groqData?.choices?.[0]?.message?.content;
          if (text) {
            return new Response(JSON.stringify({ text, provider: "groq" }), {
              status: 200,
              headers: corsHeaders
            });
          }
          errors.push("Groq returned empty text.");
        } else {
          const errBody = await groqRes.text();
          errors.push(`Groq HTTP ${groqRes.status}: ${errBody.slice(0, 140)}`);
        }
      } catch (e) {
        errors.push(`Groq fetch error: ${e.message}`);
      }
    } else {
      errors.push("GROQ_API_KEY not set in Cloudflare.");
    }

    return new Response(
      JSON.stringify({
        error: "AI engines unavailable. Ensure GEMINI_API_KEY or GROQ_API_KEY is saved in Cloudflare Pages Settings -> Variables and Secrets.",
        details: errors
      }),
      { status: 502, headers: corsHeaders }
    );
  } catch (err) {
    return new Response(JSON.stringify({ error: err.message || "Unexpected proxy error" }), {
      status: 500,
      headers: corsHeaders
    });
  }
}
```
