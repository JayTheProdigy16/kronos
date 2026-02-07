/**
 * context.js — Token estimation, context compression, conversation summarization
 */

const { ToolMessage } = require("@langchain/core/messages");

const CONTEXT_BUDGET = parseInt(process.env.CONTEXT_BUDGET_TOKENS || "8000", 10);

/**
 * Rough token estimation: ~4 chars per token.
 */
function estimateTokens(text) {
  return Math.ceil((text || "").length / 4);
}

/**
 * Estimate total tokens across an array of LangChain messages.
 */
function estimateMessageTokens(messages) {
  let total = 0;
  for (const msg of messages) {
    const content = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content);
    total += estimateTokens(content) + 4; // 4 tokens overhead per message
    if (msg.tool_calls?.length) {
      total += estimateTokens(JSON.stringify(msg.tool_calls));
    }
  }
  return total;
}

/**
 * Head+tail tool output compression.
 * Keeps last `keep` messages fully intact.
 * Older ToolMessages > threshold chars: keeps first headLen + last tailLen.
 */
function compressToolOutputs(messages, { keep = 4, threshold = 300, headLen = 150, tailLen = 150 } = {}) {
  const nonSystem = messages.filter((m) => m._getType() !== "system");
  const cutoff = nonSystem.length > keep ? nonSystem[nonSystem.length - keep] : null;
  let pastCutoff = !cutoff;

  return messages.map((msg) => {
    if (msg === cutoff) pastCutoff = true;
    if (pastCutoff) return msg;
    if (msg._getType() === "tool" && msg.content.length > threshold) {
      const head = msg.content.slice(0, headLen);
      const tail = msg.content.slice(-tailLen);
      return new ToolMessage({
        content: `[output: ${msg.content.length} chars]\n${head}\n[...]\n${tail}`,
        tool_call_id: msg.tool_call_id,
      });
    }
    return msg;
  });
}

/**
 * Drop oldest tool call pairs (AIMessage with tool_calls + following ToolMessages)
 * to reduce message count.
 */
function dropOldestToolPairs(messages, targetCount) {
  const result = [...messages];
  while (result.length > targetCount) {
    let dropped = false;
    for (let i = 0; i < result.length - 4; i++) {
      const msg = result[i];
      if (msg._getType() === "ai" && msg.tool_calls?.length > 0) {
        let end = i + 1;
        while (end < result.length && result[end]._getType() === "tool") end++;
        result.splice(i, end - i);
        dropped = true;
        break;
      }
    }
    if (!dropped) {
      // Drop oldest non-system message
      const sysCount = result.filter(m => m._getType() === "system").length;
      if (result.length > sysCount) {
        result.splice(sysCount, 1);
      } else {
        break;
      }
    }
  }
  return result;
}

/**
 * Token-aware context compression.
 * 1. Estimate tokens
 * 2. If under budget, return as-is
 * 3. Apply head+tail tool output compression
 * 4. If still over, drop oldest tool call pairs
 */
function compressContext(messages, budget = CONTEXT_BUDGET) {
  let current = estimateMessageTokens(messages);
  if (current <= budget) return messages;

  // Step 1: compress tool outputs
  let compressed = compressToolOutputs(messages);
  current = estimateMessageTokens(compressed);
  if (current <= budget) return compressed;

  // Step 2: progressively drop old tool pairs
  compressed = dropOldestToolPairs(compressed, compressed.length - 2);
  current = estimateMessageTokens(compressed);

  // Keep dropping until under budget or can't drop more
  let prevLen = Infinity;
  while (current > budget && compressed.length < prevLen) {
    prevLen = compressed.length;
    compressed = dropOldestToolPairs(compressed, compressed.length - 2);
    current = estimateMessageTokens(compressed);
  }

  return compressed;
}

/**
 * Summarize a conversation into 2-3 bullet points using the LLM.
 */
async function summarizeConversation(messages) {
  const { ChatOpenAI } = require("@langchain/openai");
  const { SystemMessage, HumanMessage } = require("@langchain/core/messages");

  const LLAMA_URL = process.env.LLAMA_URL || "http://127.0.0.1:8080";
  const llm = new ChatOpenAI({
    openAIApiKey: "sk-local",
    configuration: { baseURL: `${LLAMA_URL}/v1` },
    temperature: 0.3,
  });

  // Build conversation text (skip system messages, truncate tool outputs)
  const lines = [];
  for (const msg of messages) {
    const type = msg._getType();
    if (type === "system") continue;
    const content = typeof msg.content === "string" ? msg.content : "";
    if (type === "human") lines.push(`User: ${content.slice(0, 300)}`);
    else if (type === "ai" && content) lines.push(`Assistant: ${content.slice(0, 300)}`);
    else if (type === "tool") lines.push(`Tool result: ${content.slice(0, 100)}`);
  }

  const conversationText = lines.join("\n").slice(0, 3000);
  if (!conversationText.trim()) return null;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);

  try {
    const response = await llm.invoke([
      new SystemMessage("Summarize the following conversation in 2-3 concise bullet points. Focus on key topics discussed, decisions made, and any important outcomes. Be brief."),
      new HumanMessage(conversationText),
    ], { signal: controller.signal });

    const text = typeof response.content === "string" ? response.content : "";
    return text.replace(/<think>[\s\S]*?<\/think>/g, "").replace(/<\/?think>/g, "").trim() || null;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Clear session with summarization: summarize → save to memory → clear.
 */
async function clearSessionWithSummary(sessionKey) {
  const { getSession, clearSession } = require("./session");
  const { addMemory } = require("./memory");

  const session = await getSession(sessionKey);
  if (session.messages.length < 3) {
    clearSession(sessionKey);
    return null;
  }

  const summary = await summarizeConversation(session.messages);
  if (summary) {
    addMemory(`[Conversation summary ${new Date().toISOString().slice(0, 10)}] ${summary}`);
  }
  clearSession(sessionKey);
  return summary;
}

module.exports = {
  estimateTokens,
  estimateMessageTokens,
  compressToolOutputs,
  compressContext,
  summarizeConversation,
  clearSessionWithSummary,
};
