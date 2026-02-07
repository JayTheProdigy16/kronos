const fs = require("fs");
const path = require("path");
const readline = require("readline");
const { HumanMessage, AIMessage, ToolMessage } = require("@langchain/core/messages");

const SESSIONS_DIR = path.join(__dirname, "sessions");
const MAX_HISTORY = parseInt(process.env.MAX_HISTORY || "20", 10);

// In-memory cache: Map<sessionKey, { messages: BaseMessage[], messageIds: number[] }>
const cache = new Map();

/**
 * Smart history trimming: preferentially drops old tool call pairs
 * (AIMessage with tool_calls + following ToolMessages) before conversational messages.
 */
function trimHistory(messages, maxHistory = MAX_HISTORY) {
  while (messages.length > maxHistory) {
    // Find the oldest tool pair to drop (keep last 4 intact)
    let dropped = false;
    for (let i = 0; i < messages.length - 4; i++) {
      const msg = messages[i];
      if (msg._getType() === "ai" && msg.tool_calls?.length > 0) {
        // Drop this AIMessage and all following ToolMessages for it
        let end = i + 1;
        while (end < messages.length && messages[end]._getType() === "tool") end++;
        messages.splice(i, end - i);
        dropped = true;
        break;
      }
    }
    if (!dropped) messages.shift(); // fallback: drop oldest
  }
  return messages;
}

// Ensure sessions directory exists
function ensureDir() {
  if (!fs.existsSync(SESSIONS_DIR)) {
    fs.mkdirSync(SESSIONS_DIR, { recursive: true });
  }
}

/**
 * Resolve a grammY context to a unique session key.
 * - Private DM: dm-{chatId}
 * - Group chat: group-{chatId}
 * - Forum topic: group-{chatId}-topic-{threadId}
 */
function resolveSessionKey(ctx) {
  const chat = ctx.chat;
  if (chat.type === "private") {
    return `dm-${chat.id}`;
  }
  // Forum topics have message_thread_id
  const threadId = ctx.message?.message_thread_id;
  if (threadId) {
    return `group-${chat.id}-topic-${threadId}`;
  }
  return `group-${chat.id}`;
}

function sessionPath(sessionKey) {
  return path.join(SESSIONS_DIR, `${sessionKey}.jsonl`);
}

function idsPath(sessionKey) {
  return path.join(SESSIONS_DIR, `${sessionKey}.ids`);
}

/**
 * Append a message ID to the persistent .ids log.
 * This file survives /clear and is only deleted on /wipe.
 */
function trackMessageId(sessionKey, msgId) {
  if (!msgId) return;
  ensureDir();
  fs.appendFileSync(idsPath(sessionKey), msgId + "\n");
}

/**
 * Read ALL tracked message IDs from the persistent .ids log.
 */
function readAllMessageIds(sessionKey) {
  const filePath = idsPath(sessionKey);
  if (!fs.existsSync(filePath)) return [];
  const content = fs.readFileSync(filePath, "utf-8");
  return content
    .split("\n")
    .map((l) => parseInt(l.trim(), 10))
    .filter((n) => !isNaN(n));
}

/**
 * Load session from JSONL file on disk.
 * Reads all lines, discards everything before the last clear marker,
 * converts to LangChain messages, applies MAX_HISTORY cap.
 */
async function loadFromDisk(sessionKey) {
  const filePath = sessionPath(sessionKey);
  if (!fs.existsSync(filePath)) {
    return { messages: [], messageIds: [] };
  }

  const entries = [];
  const rl = readline.createInterface({
    input: fs.createReadStream(filePath),
    crlfDelay: Infinity,
  });

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      entries.push(JSON.parse(trimmed));
    } catch {
      // Skip malformed lines
    }
  }

  // Find last clear marker and discard everything before it
  let startIdx = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].event === "clear") {
      startIdx = i + 1;
      break;
    }
  }

  const active = entries.slice(startIdx);
  const messages = [];
  const messageIds = [];

  for (const entry of active) {
    if (entry.role === "user") {
      messages.push(new HumanMessage(entry.content));
      if (entry.msgId) messageIds.push(entry.msgId);
    } else if (entry.role === "assistant" && entry.tool_calls) {
      messages.push(new AIMessage({ content: entry.content || "", tool_calls: entry.tool_calls }));
      if (entry.msgId) messageIds.push(entry.msgId);
    } else if (entry.role === "assistant") {
      messages.push(new AIMessage(entry.content));
      if (entry.msgId) messageIds.push(entry.msgId);
    } else if (entry.role === "tool") {
      messages.push(new ToolMessage({ content: entry.content, tool_call_id: entry.tool_call_id }));
    }
  }

  // Apply MAX_HISTORY cap (smart trimming)
  trimHistory(messages);

  return { messages, messageIds };
}

/**
 * Get session — returns cached session or loads from disk.
 */
async function getSession(sessionKey) {
  if (cache.has(sessionKey)) {
    return cache.get(sessionKey);
  }
  const session = await loadFromDisk(sessionKey);
  cache.set(sessionKey, session);
  return session;
}

/**
 * Append a single entry to the JSONL file and update the in-memory cache.
 * entry: { role: "user"|"assistant", content: string, msgId?: number }
 */
function appendMessage(sessionKey, entry) {
  ensureDir();
  const line = JSON.stringify({ ...entry, ts: Math.floor(Date.now() / 1000) });
  fs.appendFileSync(sessionPath(sessionKey), line + "\n");

  // Track message ID persistently (survives /clear)
  trackMessageId(sessionKey, entry.msgId);

  // Update cache
  const session = cache.get(sessionKey);
  if (session) {
    if (entry.role === "user") {
      session.messages.push(new HumanMessage(entry.content));
    } else if (entry.role === "assistant" && entry.tool_calls) {
      session.messages.push(new AIMessage({ content: entry.content || "", tool_calls: entry.tool_calls }));
    } else if (entry.role === "assistant") {
      session.messages.push(new AIMessage(entry.content));
    } else if (entry.role === "tool") {
      session.messages.push(new ToolMessage({ content: entry.content, tool_call_id: entry.tool_call_id }));
    }
    if (entry.msgId) {
      session.messageIds.push(entry.msgId);
    }
    // Apply MAX_HISTORY cap (smart trimming)
    trimHistory(session.messages);
  }
}

/**
 * Clear session — appends a clear marker and resets in-memory cache.
 * History before the marker is ignored on next load.
 */
function clearSession(sessionKey) {
  ensureDir();
  const line = JSON.stringify({ event: "clear", ts: Math.floor(Date.now() / 1000) });
  fs.appendFileSync(sessionPath(sessionKey), line + "\n");
  cache.set(sessionKey, { messages: [], messageIds: [] });
}

/**
 * Wipe session — deletes the JSONL file and resets in-memory cache.
 * Returns the messageIds that were tracked (for Telegram deletion).
 */
async function wipeSession(sessionKey) {
  // Read ALL message IDs ever tracked (across clears)
  const messageIds = readAllMessageIds(sessionKey);

  // Delete session JSONL
  const filePath = sessionPath(sessionKey);
  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }

  // Delete persistent IDs log
  const idsFile = idsPath(sessionKey);
  if (fs.existsSync(idsFile)) {
    fs.unlinkSync(idsFile);
  }

  // Reset cache
  cache.set(sessionKey, { messages: [], messageIds: [] });
  return messageIds;
}

module.exports = {
  resolveSessionKey,
  getSession,
  appendMessage,
  clearSession,
  wipeSession,
  trackMessageId,
};
