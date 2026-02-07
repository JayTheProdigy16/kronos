/**
 * memory.js — Persistent memory with CRUD, vector index, and semantic search
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const MEMORY_DIR = path.join(__dirname, "memory");
const MEMORY_FILE = path.join(MEMORY_DIR, "MEMORY.md");
const VECTORS_FILE = path.join(MEMORY_DIR, ".vectors.json");
const EMBED_URL = process.env.EMBED_URL || "http://127.0.0.1:8081";
const EXTRACT_URL = process.env.EXTRACT_URL || "http://127.0.0.1:8082";
const MAX_MEMORY_CHARS = parseInt(process.env.MAX_MEMORY_CHARS || "4000", 10);

const EXTRACT_PROMPT = `You are a memory extraction system. Analyze the user message below for any personal facts, preferences, biographical details, goals, or important information worth remembering long-term across future conversations.

Rules:
- Only extract genuinely notable, long-lasting facts (preferences, identity, habits, projects, relationships, skills, constraints)
- Ignore transient requests, small talk, greetings, or questions that don't reveal personal info
- If multiple distinct facts exist, separate them with newlines
- Output ONLY the concise fact(s) to remember, no prefixes or explanations
- If nothing is worth remembering, respond with exactly: NONE

User message: `;

function ensureDir() {
  if (!fs.existsSync(MEMORY_DIR)) {
    fs.mkdirSync(MEMORY_DIR, { recursive: true });
  }
}

// --- CRUD ---

function loadMemory() {
  if (!fs.existsSync(MEMORY_FILE)) return "";
  return fs.readFileSync(MEMORY_FILE, "utf-8");
}

function addMemory(text) {
  ensureDir();
  const now = new Date();
  const ts = now.toISOString().slice(0, 16).replace("T", " ");
  const line = `- [${ts}] ${text.trim()}\n`;
  fs.appendFileSync(MEMORY_FILE, line);
  invalidateVectorCache();
  return true;
}

function removeMemory(text) {
  if (!fs.existsSync(MEMORY_FILE)) return 0;
  const content = fs.readFileSync(MEMORY_FILE, "utf-8");
  const lines = content.split("\n");
  const needle = text.trim().toLowerCase();
  const kept = [];
  let removed = 0;

  for (const line of lines) {
    if (line.toLowerCase().includes(needle)) {
      removed++;
    } else {
      kept.push(line);
    }
  }

  if (removed > 0) {
    fs.writeFileSync(MEMORY_FILE, kept.join("\n"));
    invalidateVectorCache();
  }
  return removed;
}

function clearMemory() {
  if (fs.existsSync(MEMORY_FILE)) fs.unlinkSync(MEMORY_FILE);
  invalidateVectorCache();
}

function invalidateVectorCache() {
  if (fs.existsSync(VECTORS_FILE)) fs.unlinkSync(VECTORS_FILE);
}

// --- Embedding + Search ---

async function embedText(text) {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);

    const res = await fetch(`${EMBED_URL}/v1/embeddings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        input: text,
        model: "qwen3-embedding-8b-q8_0.gguf",
      }),
      signal: controller.signal,
    });

    clearTimeout(timeout);

    if (!res.ok) return null;
    const json = await res.json();
    return json?.data?.[0]?.embedding || null;
  } catch {
    return null;
  }
}

function cosineSim(a, b) {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

function contentHash(content) {
  return crypto.createHash("md5").update(content).digest("hex");
}

function parseMemoryLines(content) {
  return content
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("- "));
}

async function rebuildIndex() {
  const content = loadMemory();
  if (!content.trim()) {
    if (fs.existsSync(VECTORS_FILE)) fs.unlinkSync(VECTORS_FILE);
    return;
  }

  const lines = parseMemoryLines(content);
  const entries = [];

  for (const line of lines) {
    const embedding = await embedText(line);
    if (embedding) {
      entries.push({ text: line, embedding });
    }
  }

  ensureDir();
  fs.writeFileSync(
    VECTORS_FILE,
    JSON.stringify({ hash: contentHash(content), entries })
  );
}

async function ensureIndex() {
  const content = loadMemory();
  if (!content.trim()) return;

  const hash = contentHash(content);

  if (fs.existsSync(VECTORS_FILE)) {
    try {
      const cached = JSON.parse(fs.readFileSync(VECTORS_FILE, "utf-8"));
      if (cached.hash === hash) return; // cache is fresh
    } catch {
      // corrupted cache, rebuild
    }
  }

  await rebuildIndex();
}

async function searchMemory(query, topK = 10) {
  await ensureIndex();

  if (!fs.existsSync(VECTORS_FILE)) return [];

  let cached;
  try {
    cached = JSON.parse(fs.readFileSync(VECTORS_FILE, "utf-8"));
  } catch {
    return [];
  }

  if (!cached.entries || cached.entries.length === 0) return [];

  const queryVec = await embedText(query);
  if (!queryVec) return [];

  const scored = cached.entries.map((entry) => ({
    text: entry.text,
    score: cosineSim(queryVec, entry.embedding),
  }));

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, topK).map((s) => s.text);
}

// --- BM25 Scoring ---

const MEMORY_VECTOR_WEIGHT = parseFloat(process.env.MEMORY_VECTOR_WEIGHT || "0.7");

function tokenize(text) {
  return text.toLowerCase().replace(/[^\w\s]/g, "").split(/\s+/).filter((w) => w.length > 2);
}

function bm25Score(queryTokens, docTokens, avgDocLength, k1 = 1.5, b = 0.75) {
  const docLen = docTokens.length;
  const tf = {};
  for (const t of docTokens) tf[t] = (tf[t] || 0) + 1;

  let score = 0;
  for (const term of queryTokens) {
    const termFreq = tf[term] || 0;
    if (termFreq === 0) continue;
    const numerator = termFreq * (k1 + 1);
    const denominator = termFreq + k1 * (1 - b + b * (docLen / avgDocLength));
    score += numerator / denominator;
  }
  return score;
}

function normalize(scores) {
  if (scores.length === 0) return scores;
  const max = Math.max(...scores.map((s) => s.score));
  if (max === 0) return scores.map((s) => ({ ...s, score: 0 }));
  return scores.map((s) => ({ ...s, score: s.score / max }));
}

async function hybridSearch(query, topK = 10) {
  const content = loadMemory();
  if (!content.trim()) return [];

  const lines = parseMemoryLines(content);
  if (lines.length === 0) return [];

  const queryTokens = tokenize(query);
  const docTokens = lines.map((l) => tokenize(l));
  const avgDocLength = docTokens.reduce((sum, d) => sum + d.length, 0) / docTokens.length;

  // BM25 scores
  const bm25Scores = normalize(
    lines.map((line, i) => ({
      text: line,
      score: bm25Score(queryTokens, docTokens[i], avgDocLength),
    }))
  );

  // Vector scores
  let vectorScores;
  const vecResults = await searchMemory(query, lines.length);
  if (vecResults.length > 0) {
    // searchMemory returns sorted text array; we need to map scores
    // Re-do vector scoring to get actual scores
    await ensureIndex();
    let cached;
    try {
      cached = JSON.parse(fs.readFileSync(VECTORS_FILE, "utf-8"));
    } catch {
      cached = { entries: [] };
    }
    const queryVec = await embedText(query);
    if (queryVec && cached.entries.length > 0) {
      const rawVec = lines.map((line) => {
        const entry = cached.entries.find((e) => e.text === line);
        return {
          text: line,
          score: entry ? cosineSim(queryVec, entry.embedding) : 0,
        };
      });
      vectorScores = normalize(rawVec);
    } else {
      vectorScores = lines.map((line) => ({ text: line, score: 0 }));
    }
  } else {
    vectorScores = lines.map((line) => ({ text: line, score: 0 }));
  }

  // Combine scores
  const combined = lines.map((line, i) => ({
    text: line,
    score: MEMORY_VECTOR_WEIGHT * (vectorScores[i]?.score || 0) +
           (1 - MEMORY_VECTOR_WEIGHT) * (bm25Scores[i]?.score || 0),
  }));

  combined.sort((a, b) => b.score - a.score);
  return combined.filter((s) => s.score > 0).slice(0, topK).map((s) => s.text);
}

function keywordSearch(content, query, topK = 10) {
  const lines = parseMemoryLines(content);
  const words = query
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w.length > 2);

  if (words.length === 0) return lines.slice(0, topK);

  const scored = lines.map((line) => {
    const lower = line.toLowerCase();
    const hits = words.filter((w) => lower.includes(w)).length;
    return { text: line, score: hits };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored
    .filter((s) => s.score > 0)
    .slice(0, topK)
    .map((s) => s.text);
}

async function getMemoryForPrompt(userMessage) {
  const content = loadMemory();
  if (!content.trim()) return "";

  if (content.length <= MAX_MEMORY_CHARS) return content;

  // Large memory — use hybrid search (vector + BM25)
  const results = await hybridSearch(userMessage);
  if (results.length > 0) return results.join("\n");

  // Fallback: keyword matching
  const kwResults = keywordSearch(content, userMessage);
  return kwResults.length > 0 ? kwResults.join("\n") : "";
}

// --- Auto-memory extraction via LLM ---

async function extractNotableMemory(userMessage) {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);

    const res = await fetch(`${EXTRACT_URL}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        messages: [
          { role: "user", content: EXTRACT_PROMPT + userMessage },
        ],
        max_tokens: 200,
        temperature: 0,
      }),
      signal: controller.signal,
    });

    clearTimeout(timeout);

    if (!res.ok) return null;
    const json = await res.json();
    const reply = json?.choices?.[0]?.message?.content?.trim();

    if (!reply || reply.toUpperCase() === "NONE") return null;

    // Filter out lines that are just "NONE" or empty
    const facts = reply
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && l.toUpperCase() !== "NONE");

    return facts.length > 0 ? facts : null;
  } catch {
    return null;
  }
}

async function autoRemember(userMessage) {
  const facts = await extractNotableMemory(userMessage);
  if (!facts) return;

  const existing = loadMemory().toLowerCase();
  for (const fact of facts) {
    // Skip if a substantially similar entry already exists
    if (existing.includes(fact.toLowerCase())) continue;
    addMemory(fact);
    console.log(`[auto-memory] Saved: ${fact}`);
  }
}

module.exports = {
  loadMemory,
  addMemory,
  removeMemory,
  clearMemory,
  embedText,
  cosineSim,
  rebuildIndex,
  ensureIndex,
  searchMemory,
  getMemoryForPrompt,
  autoRemember,
  bm25Score,
  hybridSearch,
  tokenize,
  normalize,
};
