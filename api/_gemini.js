// api/_gemini.js — shared Gemini plumbing.
// Files starting with "_" are not routes; this is imported by _ai.js.
//
// Model IDs come and go: Google retires them, closes old ones to new keys, and new ones
// sometimes reject options older ones accepted. So instead of trusting one name:
//   1. ask the key which models it can use and rank them, FASTEST first,
//   2. try at most two of them, each with a hard time limit, and remember the winner,
//   3. put failing or slow models in a penalty box so the next request skips them,
//   4. switch thinking as low as each model allows, learning what it accepts.
//
// WHY "fastest first" (Dec 2026). Ranking used to be "newest Flash first", which picked
// gemini-3.8-flash. That model has had a widely reported latency regression since late
// Nov 2026 (13-59 s before the first byte, 503s, timeouts), and its thinking can only go
// down to "low", not off. Our jobs are short (a JSON estimate, a few lines of coaching),
// so a model that can switch thinking to "minimal" (3.6 Flash, Flash-Lite) is both faster
// and good enough. 3.8 Flash stays in the list as a fallback.
//
// WHY the time limits. There used to be none on Gemini calls, and Vercel lets a function
// run for 300 s, so one hung request could leave the user waiting minutes. Now a model gets
// a few seconds (and all Gemini tries together a bit more); then the chain moves on
// to another model, then Groq.

const BASE = "https://generativelanguage.googleapis.com/v1beta";
const LIST_URL = BASE + "/models?pageSize=200";
const GEN_URL = (m) => BASE + "/models/" + m + ":generateContent";

const LIST_TTL = 6 * 60 * 60 * 1000;      // re-discover twice a day on a warm instance
const COOLDOWN_SOFT = 10 * 60 * 1000;     // 429 / 5xx / too slow — probably temporary
const COOLDOWN_HARD = 24 * 60 * 60 * 1000; // 400 / 403 / 404 — this key can't use it
const MAX_TRIES = 2;                       // more than two Gemini models = too long a wait
// Time budgets, ms. Each model gets at most PER_*; all Gemini attempts together at most
// TOTAL_*. After that the chain in _ai.js moves on to Groq / OpenRouter.
const PER_TEXT = 6500, TOTAL_TEXT = 11000;
const PER_IMAGE = 11000, TOTAL_IMAGE = 18000;
const SLOW_MS = 7000;                      // answered, but this slow: skip it for a while
const LIST_TIMEOUT = 3000;

// Always available as a floor, fastest first.
const FLOOR = ["gemini-3.6-flash", "gemini-3.5-flash-lite", "gemini-2.5-flash"];

let listCache = { ids: null, at: 0 };
let winner = null;                         // last model that answered quickly
const penalty = new Map();                 // model -> timestamp when it may be retried
const thinkMode = new Map();               // model -> index into THINK_LADDER it accepts
const lastMs = new Map();                  // model -> how long its last call took

const SKIP = /(image|vision|tts|audio|live|embedding|aqa|learnlm|gemma|dialog|thinking-exp|computer-use|robotics)/i;

function version(id) {
  const m = String(id).match(/^gemini-(\d+)(?:\.(\d+))?/i);
  return m ? { major: parseInt(m[1], 10), minor: m[2] ? parseInt(m[2], 10) : 0 } : null;
}
// Models whose thinking can go to "minimal" (near off). Per Google's thinking-level table.
function canMinimal(id) {
  const v = version(id);
  if (!v || v.major < 3) return false;
  return /flash-lite/i.test(id) || /^gemini-3\.6-flash/i.test(id) || /^gemini-3-flash-preview/i.test(id);
}

// Higher is better. Speed dominates (can it think "minimal"?); then version; then plain
// Flash over Flash-Lite (smarter, still fast); then stable over preview.
export function scoreModel(rawName) {
  const id = String(rawName || "").replace(/^models\//, "");
  if (!/^gemini-/i.test(id) || !/flash/i.test(id) || SKIP.test(id)) return null;
  const v = version(id);
  if (!v) return null;
  const lite = /flash-lite/i.test(id);
  const preview = /(preview|-exp\b|experimental)/i.test(id);
  return { id, score: (canMinimal(id) ? 100000 : 0) + v.major * 1000 + v.minor * 10 + (lite ? 0 : 5) + (preview ? 0 : 2) };
}

export function bestFlash(models) {
  const ranked = rankFlash(models);
  return ranked.length ? ranked[0] : null;
}
export function rankFlash(models) {
  return (models || [])
    .filter((m) => !m.supportedGenerationMethods || m.supportedGenerationMethods.includes("generateContent"))
    .map((m) => scoreModel(m.name))
    .filter(Boolean)
    .sort((a, b) => b.score - a.score)
    .map((m) => m.id);
}

async function withTimeout(url, opts, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try { return await fetch(url, { ...opts, signal: ctrl.signal }); }
  finally { clearTimeout(t); }
}

async function discover(key) {
  if (listCache.ids && Date.now() - listCache.at < LIST_TTL) return listCache.ids;
  try {
    const r = await withTimeout(LIST_URL, { headers: { "x-goog-api-key": key } }, LIST_TIMEOUT);
    if (!r.ok) return listCache.ids || [];
    const j = await r.json();
    const ids = rankFlash(j && j.models);
    listCache = { ids, at: Date.now() };
    return ids;
  } catch { return listCache.ids || []; }
}

const benched = (m) => penalty.has(m) && penalty.get(m) > Date.now();

// Models to try, in order: pinned env > last winner > discovered (fastest first) > floor.
export async function candidates(key) {
  if (process.env.GEMINI_MODEL) return [process.env.GEMINI_MODEL];
  const found = await discover(key);
  const all = [...(winner ? [winner] : []), ...found, ...FLOOR];
  const seen = new Set();
  const ordered = all.filter((m) => m && !seen.has(m) && seen.add(m));
  const usable = ordered.filter((m) => !benched(m));
  return (usable.length ? usable : ordered).slice(0, MAX_TRIES);   // if everything is benched, try anyway
}

// Thinking settings to try, lowest first. If a model rejects one (HTTP 400 that mentions
// thinking), we step down the ladder and remember where it landed.
//   Gemini 3+: thinkingLevel "minimal" where allowed, else "low".
//   Gemini 2.x: thinkingBudget 0.
//   Last resort: no thinking setting at all (extra token headroom, since thinking eats it).
function ladderFor(model) {
  const v = version(model);
  if (v && v.major >= 3) return canMinimal(model) ? ["minimal", "low", "none"] : ["low", "none"];
  return ["budget0", "none"];
}

export function bodyFor(model, parts, temperature, maxOutputTokens, step = 0) {
  const ladder = ladderFor(model);
  const mode = ladder[Math.min(step, ladder.length - 1)];
  const v = version(model);
  const generationConfig = { maxOutputTokens };
  // Gemini 3.6+ ignores temperature, and Google advises leaving Gemini 3 at its default.
  if (!v || v.major < 3) generationConfig.temperature = temperature;
  if (mode === "budget0") generationConfig.thinkingConfig = { thinkingBudget: 0 };
  else if (mode === "none") generationConfig.maxOutputTokens = Math.round(maxOutputTokens * 2.5);
  else {
    generationConfig.thinkingConfig = { thinkingLevel: mode };
    if (mode === "low") generationConfig.maxOutputTokens = Math.round(maxOutputTokens * 1.8);   // low still thinks a bit
  }
  return JSON.stringify({ contents: [{ role: "user", parts }], generationConfig });
}

function failure(status, text) {
  const self = { ok: false, status, json: async () => ({}), text: async () => text, clone: () => self };
  return self;
}

// Tries up to two models, each with a time limit. Returns the successful Response, or the
// most informative failure (429 preferred, so the app can say "busy" not "broken").
export async function generate(key, { parts, temperature = 0.3, maxOutputTokens = 200 }) {
  const list = await candidates(key);
  const img = (parts || []).some((p) => p && p.inlineData);
  const per = img ? PER_IMAGE : PER_TEXT;
  const deadline = Date.now() + (img ? TOTAL_IMAGE : TOTAL_TEXT);
  let lastFail = null, rateLimited = null;

  for (const model of list) {
    if (deadline - Date.now() < 1500) break;              // not enough time left to be worth it
    const ladder = ladderFor(model);
    let step = thinkMode.get(model) || 0;
    const started = Date.now();
    const stopAt = Math.min(started + per, deadline);
    let r = null;

    while (true) {
      const left = stopAt - Date.now();
      if (left <= 300) { r = failure(504, "Timed out"); break; }
      try {
        r = await withTimeout(GEN_URL(model), {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": key },
          body: bodyFor(model, parts, temperature, maxOutputTokens, step),
        }, left);
      } catch (e) {
        r = failure(e && e.name === "AbortError" ? 504 : 503, String(e).slice(0, 120));
        break;
      }
      // Rejected the thinking setting: step down the ladder and try the same model again.
      if (r.status === 400 && step < ladder.length - 1) {
        const text = await r.clone().text().catch(() => "");
        if (/thinking/i.test(text)) { step += 1; thinkMode.set(model, step); continue; }
      }
      break;
    }

    const took = Date.now() - started;
    lastMs.set(model, took);

    if (r.ok) {
      penalty.delete(model);
      if (took > SLOW_MS) { penalty.set(model, Date.now() + COOLDOWN_SOFT); if (winner === model) winner = null; }
      else winner = model;
      r.modelUsed = model; r.tookMs = took;
      return r;
    }

    if (r.status === 429) { penalty.set(model, Date.now() + COOLDOWN_SOFT); rateLimited = r; }
    else if (r.status >= 500) { penalty.set(model, Date.now() + COOLDOWN_SOFT); lastFail = lastFail || r; }
    else { penalty.set(model, Date.now() + COOLDOWN_HARD); lastFail = lastFail || r; }   // 400/403/404
    if (winner === model) winner = null;
  }

  const out = rateLimited || lastFail;
  if (out) out.modelUsed = list[list.length - 1];
  return out || failure(503, "No Gemini model available");
}

// For tests / diagnostics.
export function _reset() { listCache = { ids: null, at: 0 }; winner = null; penalty.clear(); thinkMode.clear(); lastMs.clear(); }
export function _state() {
  const now = Date.now();
  return {
    winner,
    tried: Object.fromEntries([...lastMs.entries()].map(([m, ms]) => [m, ms + " ms"])),
    benched: [...penalty.entries()].filter(([, t]) => t > now).map(([m, t]) => ({ model: m, retryInSeconds: Math.round((t - now) / 1000) })),
    thinking: Object.fromEntries([...thinkMode.entries()].map(([m, s]) => [m, ladderFor(m)[s]])),
  };
}
