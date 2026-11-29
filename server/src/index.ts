/**
 * GutLog server — a Cloudflare Worker.
 *
 *   POST   /ai     { task: "meal" | "voice" | "menu", image?, text?, now? }  -> { result }
 *   GET    /board                                                            -> { entries }
 *   POST   /board  { token, top, tip }                                       -> { ok }
 *   DELETE /board  { token }                                                 -> { ok }
 *
 * The prompts live here, not in the page, so the endpoint cannot be used
 * as a free general-purpose Claude proxy. Each IP gets a daily allowance.
 */
import Anthropic from "@anthropic-ai/sdk";

export interface Env {
  ANTHROPIC_API_KEY: string; // set with: npx wrangler secret put ANTHROPIC_API_KEY
  BOARD: KVNamespace; // community board + rate-limit counters
  ALLOWED_ORIGINS: string; // comma-separated, e.g. "https://yourname.github.io"
  DAILY_AI_LIMIT?: string; // smart requests per IP per day (default 40)
}

// Haiku 5.5: fast and low-cost, enough for reading a dish, a menu or a sentence.
const MODEL = "claude-haiku-5-5";
const TAGS = ["Dairy", "Gluten", "High-FODMAP", "Spicy", "Caffeine", "Fried / fatty", "Alcohol", "Raw veg", "Sugar alcohols", "Large portion"];
const SYMPTOMS = ["Bloating", "Pain", "Gas", "Nausea", "Urgency", "Cramping"];
const MAX_IMAGE_B64 = 4_000_000; // ~3 MB of JPEG

/* ---------------- helpers ---------------- */

function corsHeaders(req: Request, env: Env): Record<string, string> {
  const origin = req.headers.get("origin") ?? "";
  const allowed = env.ALLOWED_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean);
  const ok = allowed.includes("*") || allowed.includes(origin);
  return {
    "access-control-allow-origin": ok ? origin || "*" : allowed[0] ?? "",
    "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
    "access-control-allow-headers": "content-type",
    "access-control-max-age": "86400",
    vary: "origin",
  };
}

function originAllowed(req: Request, env: Env): boolean {
  const allowed = env.ALLOWED_ORIGINS.split(",").map((s) => s.trim());
  return allowed.includes("*") || allowed.includes(req.headers.get("origin") ?? "");
}

function json(data: unknown, status: number, cors: Record<string, string>): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...cors } });
}

async function sha(s: string): Promise<string> {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("").slice(0, 24);
}

/** Returns false when this IP has used up today's allowance for `bucket`. */
async function takeQuota(env: Env, req: Request, bucket: string, limit: number): Promise<boolean> {
  const ip = req.headers.get("cf-connecting-ip") ?? "unknown";
  const day = new Date().toISOString().slice(0, 10);
  const key = `rl:${bucket}:${await sha(ip)}:${day}`;
  const used = Number((await env.BOARD.get(key)) ?? "0");
  if (used >= limit) return false;
  await env.BOARD.put(key, String(used + 1), { expirationTtl: 60 * 60 * 48 });
  return true;
}

/** Pull one JSON value out of Claude's reply (whole text, a code fence, or first {/[ to last }/]). */
function parseJson(text: string): unknown {
  const tries = [text.trim()];
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) tries.push(fence[1].trim());
  const a = text.search(/[[{]/);
  const b = Math.max(text.lastIndexOf("}"), text.lastIndexOf("]"));
  if (a >= 0 && b > a) tries.push(text.slice(a, b + 1));
  for (const t of tries) {
    try {
      return JSON.parse(t);
    } catch {
      /* try the next shape */
    }
  }
  throw new Error("no JSON in reply");
}

/* ---------------- prompts (server-owned) ---------------- */

function buildPrompt(task: string, text: string, now: string, hasImage: boolean): string | null {
  const tags = JSON.stringify(TAGS);
  if (task === "meal" && hasImage) {
    return `You help someone with IBS keep a food diary. Look at the photo of their meal.
Reply with only JSON: {"name": short dish name in English, "tags": array using only these exact values that likely apply: ${tags}, "note": one short sentence naming likely trigger ingredients}.
Example: {"name":"Beef noodle soup","tags":["Gluten","High-FODMAP"],"note":"Wheat noodles; broth likely has garlic and onion."}`;
  }
  if (task === "voice" && text) {
    return `Turn this IBS diary note into structured entries. Current local time: ${now || new Date().toString()}.
Reply with only a JSON array. Each item is one of:
{"kind":"meal","name":string,"tags":[only from ${tags}],"minutesAgo":number}
{"kind":"symptom","types":[only from ${JSON.stringify(SYMPTOMS)}],"sev":1-10,"minutesAgo":number}
{"kind":"bowel","bristol":1-7,"minutesAgo":number}
{"kind":"context","stress":1-5,"sleep":hours}
Guess sensible values when vague (e.g. "pretty bad" = 7). Use minutesAgo 0 for "now".
Note: """${text}"""`;
  }
  if (task === "menu" && (text || hasImage)) {
    return `You help someone with IBS order at a restaurant. ${hasImage ? "Read the dishes on this menu photo (max 15)." : "Dishes:\n" + text}
For each dish, guess the likely trigger categories from ingredients typically used. Reply with only a JSON array of {"dish":string,"tags":[only from ${tags}],"tip":"one short thing to ask the waiter, under 10 words"}.`;
  }
  return null;
}

/* ---------------- routes ---------------- */

async function handleAI(req: Request, env: Env, cors: Record<string, string>): Promise<Response> {
  if (!originAllowed(req, env)) return json({ error: "origin not allowed" }, 403, cors);
  let body: { task?: string; text?: string; image?: string; now?: string };
  try {
    body = await req.json();
  } catch {
    return json({ error: "bad json" }, 400, cors);
  }
  const text = String(body.text ?? "").slice(0, 2000);
  const image = typeof body.image === "string" && body.image.length <= MAX_IMAGE_B64 ? body.image : "";
  const prompt = buildPrompt(String(body.task ?? ""), text, String(body.now ?? "").slice(0, 80), !!image);
  if (!prompt) return json({ error: "unknown task" }, 400, cors);

  const limit = Number(env.DAILY_AI_LIMIT ?? "40");
  if (!(await takeQuota(env, req, "ai", limit))) return json({ error: "daily limit reached" }, 429, cors);

  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const content: Anthropic.ContentBlockParam[] = [];
  if (image) content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: image } });
  content.push({ type: "text", text: prompt });

  try {
    const response = await client.messages.create({
      model: MODEL,
      max_tokens: 4000,
      output_config: { effort: "low" },
      messages: [{ role: "user", content }],
    });
    if (response.stop_reason === "refusal") return json({ error: "declined" }, 422, cors);
    const reply = response.content
      .filter((b): b is Anthropic.TextBlock => b.type === "text")
      .map((b) => b.text)
      .join("");
    return json({ result: parseJson(reply) }, 200, cors);
  } catch (error) {
    if (error instanceof Anthropic.RateLimitError) return json({ error: "busy, try later" }, 429, cors);
    if (error instanceof Anthropic.AuthenticationError) return json({ error: "server key missing or invalid" }, 500, cors);
    if (error instanceof Anthropic.APIError) return json({ error: `upstream ${error.status}` }, 502, cors);
    return json({ error: "could not read the reply" }, 502, cors);
  }
}

async function handleBoard(req: Request, env: Env, cors: Record<string, string>): Promise<Response> {
  if (req.method === "GET") {
    const entries: { id: string; top: string[]; tip: string; at: number }[] = [];
    let cursor: string | undefined;
    do {
      const page = await env.BOARD.list<{ top: string[]; tip: string; at: number }>({ prefix: "b:", cursor });
      for (const k of page.keys) if (k.metadata) entries.push({ id: k.name.slice(2), ...k.metadata });
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor && entries.length < 2000);
    return json({ entries }, 200, { ...cors, "cache-control": "max-age=30" });
  }

  if (!originAllowed(req, env)) return json({ error: "origin not allowed" }, 403, cors);
  let body: { token?: string; top?: unknown; tip?: unknown };
  try {
    body = await req.json();
  } catch {
    return json({ error: "bad json" }, 400, cors);
  }
  const token = String(body.token ?? "");
  if (token.length < 16 || token.length > 100) return json({ error: "bad token" }, 400, cors);
  if (!(await takeQuota(env, req, "board", 30))) return json({ error: "daily limit reached" }, 429, cors);
  const key = `b:${await sha(token)}`;

  if (req.method === "DELETE") {
    await env.BOARD.delete(key);
    return json({ ok: true }, 200, cors);
  }
  if (req.method === "POST") {
    const top = (Array.isArray(body.top) ? body.top : []).filter((t): t is string => TAGS.includes(String(t))).slice(0, 3);
    if (!top.length) return json({ error: "no triggers to share" }, 400, cors);
    const tip = String(body.tip ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 140);
    await env.BOARD.put(key, "", { metadata: { top, tip, at: Date.now() } });
    return json({ ok: true }, 200, cors);
  }
  return json({ error: "method not allowed" }, 405, cors);
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const cors = corsHeaders(req, env);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const { pathname } = new URL(req.url);
    if (pathname === "/ai" && req.method === "POST") return handleAI(req, env, cors);
    if (pathname === "/board") return handleBoard(req, env, cors);
    if (pathname === "/") return json({ ok: true, service: "gutlog" }, 200, cors);
    return json({ error: "not found" }, 404, cors);
  },
};
