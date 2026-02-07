/**
 * web.js -- Web search, fetch, and send_image tools
 * Tools: web_search, web_fetch, send_image
 */

const { registerTool } = require("./tools");

// --- Config ---
const SEARXNG_URL = process.env.SEARXNG_URL || "http://127.0.0.1:8888";
const JINA_API_KEY = process.env.JINA_API_KEY || "";
const SEARCH_CACHE_TTL = 15 * 60 * 1000; // 15 minutes

// --- Search Cache ---
const searchCache = new Map();

function getCached(key) {
  const entry = searchCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > SEARCH_CACHE_TTL) {
    searchCache.delete(key);
    return null;
  }
  return entry.data;
}

function setCache(key, data) {
  searchCache.set(key, { data, ts: Date.now() });
  // Periodic cleanup
  if (searchCache.size > 100) {
    const now = Date.now();
    for (const [k, v] of searchCache) {
      if (now - v.ts > SEARCH_CACHE_TTL) searchCache.delete(k);
    }
  }
}

// --- Security helpers ---

function isPrivateUrl(url) {
  try {
    const parsed = new URL(url);
    const hostname = parsed.hostname;
    if (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1") return true;
    if (hostname.startsWith("10.") || hostname.startsWith("192.168.")) return true;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(hostname)) return true;
    if (hostname.endsWith(".local") || hostname.endsWith(".internal")) return true;
    return false;
  } catch {
    return true;
  }
}

function validateUrl(url) {
  try {
    const parsed = new URL(url);
    if (!["http:", "https:"].includes(parsed.protocol)) {
      throw new Error("Only http and https URLs are allowed");
    }
    if (isPrivateUrl(url)) {
      throw new Error("Access to private/local URLs is not allowed");
    }
    return parsed.href;
  } catch (err) {
    throw new Error(`Invalid URL: ${err.message}`);
  }
}

function truncateAtBoundary(text, maxChars) {
  if (text.length <= maxChars) return text;
  const truncated = text.slice(0, maxChars);
  // Try to cut at sentence boundary
  const lastPeriod = truncated.lastIndexOf(". ");
  const lastNewline = truncated.lastIndexOf("\n");
  const cutPoint = Math.max(lastPeriod, lastNewline);
  if (cutPoint > maxChars * 0.5) {
    return truncated.slice(0, cutPoint + 1) + "\n[...truncated]";
  }
  return truncated + "\n[...truncated]";
}

// --- Tool Schemas ---

const WEB_SEARCH_SCHEMA = {
  type: "function",
  function: {
    name: "web_search",
    description: "Search the web using SearXNG. Returns titles, URLs, and snippets for the top results.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "The search query" },
        max_results: { type: "integer", description: "Number of results (1-20, default 5)" },
      },
      required: ["query"],
    },
  },
};

const WEB_FETCH_SCHEMA = {
  type: "function",
  function: {
    name: "web_fetch",
    description: "Fetch a web page and return its content as clean markdown text. Uses Jina Reader for extraction.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "The URL to fetch" },
        max_chars: { type: "integer", description: "Maximum characters to return (default 8000)" },
      },
      required: ["url"],
    },
  },
};

const SEND_IMAGE_SCHEMA = {
  type: "function",
  function: {
    name: "send_image",
    description: "Send an image to the current chat. Source can be a URL or a local file path.",
    parameters: {
      type: "object",
      properties: {
        source: { type: "string", description: "URL or local file path of the image" },
        caption: { type: "string", description: "Optional caption for the image" },
      },
      required: ["source"],
    },
  },
};

// --- web_search handler ---

registerTool(WEB_SEARCH_SCHEMA, async (args) => {
  const query = args.query || "";
  const maxResults = Math.min(Math.max(args.max_results || 5, 1), 20);
  const cacheKey = `search:${query}:${maxResults}`;

  const cached = getCached(cacheKey);
  if (cached) return cached;

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);

    const params = new URLSearchParams({
      q: query,
      format: "json",
      pageno: "1",
    });

    const url = `${SEARXNG_URL}/search?${params}`;
    const res = await fetch(url, {
      headers: { "Accept": "application/json" },
      signal: controller.signal,
    });

    clearTimeout(timeout);

    if (!res.ok) {
      return `Search error: HTTP ${res.status} ${res.statusText}`;
    }

    const data = await res.json();
    const results = (data.results || []).slice(0, maxResults);

    if (results.length === 0) return `No results found for: ${query}`;

    const formatted = results.map((r, i) =>
      `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.content || "(no snippet)"}`
    ).join("\n\n");

    const result = `Search results for "${query}":\n\n${formatted}`;
    setCache(cacheKey, result);
    return result;
  } catch (err) {
    if (err.name === "AbortError") return "Search timed out after 15 seconds.";
    return `Search error: ${err.message}`;
  }
});

// --- web_fetch handler ---

registerTool(WEB_FETCH_SCHEMA, async (args) => {
  const maxChars = args.max_chars || 8000;
  let url;
  try {
    url = validateUrl(args.url);
  } catch (err) {
    return `Error: ${err.message}`;
  }

  const cacheKey = `fetch:${url}:${maxChars}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  // Try Jina Reader first
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);

    const headers = { "Accept": "text/markdown" };
    if (JINA_API_KEY) headers["Authorization"] = `Bearer ${JINA_API_KEY}`;

    const res = await fetch(`https://r.jina.ai/${url}`, {
      headers,
      signal: controller.signal,
    });

    clearTimeout(timeout);

    if (res.ok) {
      const text = await res.text();
      if (text.trim().length > 0) {
        const result = truncateAtBoundary(text, maxChars);
        setCache(cacheKey, result);
        return result;
      }
    }
  } catch {
    // Fall through to fallback
  }

  // Fallback: try @mozilla/readability + linkedom
  try {
    const { Readability } = require("@mozilla/readability");
    const { parseHTML } = require("linkedom");

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);

    const res = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; Kronos/5.0)" },
      signal: controller.signal,
    });

    clearTimeout(timeout);

    if (!res.ok) return `Fetch error: HTTP ${res.status} ${res.statusText}`;

    const html = await res.text();
    const { document } = parseHTML(html);
    const reader = new Readability(document);
    const article = reader.parse();

    if (article && article.textContent) {
      const result = truncateAtBoundary(article.textContent, maxChars);
      setCache(cacheKey, result);
      return result;
    }

    return `Fetched ${url} but could not extract readable content.`;
  } catch (err) {
    if (err.code === "MODULE_NOT_FOUND") {
      return `Fetch failed: Jina Reader unavailable and readability fallback not installed. Run: npm install @mozilla/readability linkedom`;
    }
    return `Fetch error: ${err.message}`;
  }
});

// --- send_image handler ---

registerTool(SEND_IMAGE_SCHEMA, async (args, callbacks) => {
  const source = args.source || "";
  const caption = args.caption || "";

  if (!callbacks.onSendImage) {
    return "Error: Image sending not available in this context.";
  }

  try {
    // Determine if URL or file path
    const isUrl = source.startsWith("http://") || source.startsWith("https://");

    if (isUrl) {
      validateUrl(source);
      await callbacks.onSendImage(source, caption, "url");
      return `Image sent from URL: ${source}`;
    } else {
      // Local file -- validate through file sandboxing
      const { validatePath } = require("./files");
      const filePath = validatePath(source);
      const fs = require("fs");
      if (!fs.existsSync(filePath)) return `Error: file not found: ${source}`;
      await callbacks.onSendImage(filePath, caption, "file");
      return `Image sent from file: ${source}`;
    }
  } catch (err) {
    return `Error sending image: ${err.message}`;
  }
});

module.exports = { validateUrl, isPrivateUrl, truncateAtBoundary, searchCache };
