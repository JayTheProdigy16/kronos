require("dotenv").config();
const { ChatOpenAI } = require("@langchain/openai");
const { AIMessage, ToolMessage } = require("@langchain/core/messages");
const { getAllSchemas, getHandler, getSchemaByName, searchTools } = require("./tools");
const { compressContext } = require("./context");

// Load all tool modules (triggers registration)
require("./terminal");
require("./files");
require("./web");
require("./cron");
require("./delegate");
if (process.env.BROWSER_ENABLED === "true") require("./browser");
if (process.env.VOICE_ENABLED === "true") require("./voice");

const LLAMA_URL = process.env.LLAMA_URL || "http://127.0.0.1:8080";
const MAX_TOOL_ITERATIONS = parseInt(process.env.MAX_TOOL_ITERATIONS || "10", 10);
const LLM_MAX_RETRIES = parseInt(process.env.LLM_MAX_RETRIES || "3", 10);
const SELF_REFLECTION_ENABLED = process.env.SELF_REFLECTION_ENABLED === "true";
const SELF_REFLECTION_MIN_TOOLS = parseInt(process.env.SELF_REFLECTION_MIN_TOOLS || "3", 10);

/**
 * Strip <think> blocks and orphaned </think> tags from Qwen3 output.
 */
function stripThinking(text) {
  return text
    .replace(/<think>[\s\S]*?<\/think>/g, "")
    .replace(/<\/?think>/g, "")
    .trim();
}

const llm = new ChatOpenAI({
  openAIApiKey: "sk-local",
  configuration: {
    baseURL: `${LLAMA_URL}/v1`,
  },
  temperature: parseFloat(process.env.LLAMA_TEMPERATURE || "0.6"),
  topP: parseFloat(process.env.LLAMA_TOP_P || "0.9"),
});

/**
 * Invoke LLM with retry and exponential backoff.
 * Retries on transient errors (ECONNREFUSED, ECONNRESET, timeout, abort, 5xx).
 * Non-retryable errors (4xx, parse) fail immediately.
 */
async function invokeWithRetry(llmInstance, messages, options, maxRetries = LLM_MAX_RETRIES) {
  const delays = [1000, 3000, 9000];
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await llmInstance.invoke(messages, options);
    } catch (err) {
      const msg = err.message || "";
      const isTransient =
        msg.includes("ECONNREFUSED") ||
        msg.includes("ECONNRESET") ||
        msg.includes("timeout") ||
        msg.includes("abort") ||
        msg.includes("503") ||
        msg.includes("502") ||
        msg.includes("500") ||
        msg.includes("429");

      if (!isTransient || attempt >= maxRetries) throw err;

      const delay = delays[attempt] || delays[delays.length - 1];
      console.log(`[llm] Retry ${attempt + 1}/${maxRetries} after ${delay}ms: ${msg.slice(0, 100)}`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

/**
 * Stream a response from the LLM.
 * @param {BaseMessage[]} messages - Full message array (system + history)
 * @param {(text: string) => void} onChunk - Called with each text chunk
 * @returns {Promise<string>} Full accumulated response text
 */
async function streamResponse(messages, onChunk) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 120_000);

  try {
    const stream = await llm.stream(messages, { signal: controller.signal });
    let fullText = "";

    for await (const chunk of stream) {
      const content = chunk.content;
      if (typeof content === "string" && content) {
        fullText += content;
        onChunk(content);
      }
    }

    return stripThinking(fullText);
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Self-reflection: ask LLM to verify its own response after complex tool use.
 * Returns corrected text if needed, original text otherwise.
 */
async function selfReflect(llmInstance, finalText, toolIterations) {
  if (!SELF_REFLECTION_ENABLED || toolIterations < SELF_REFLECTION_MIN_TOOLS) {
    return finalText;
  }

  try {
    const { SystemMessage, HumanMessage } = require("@langchain/core/messages");
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);

    const response = await llmInstance.invoke([
      new SystemMessage("Review the following AI response for completeness and correctness. If it is complete and correct, respond with exactly: LGTM. If not, provide a corrected version."),
      new HumanMessage(finalText),
    ], { signal: controller.signal });

    clearTimeout(timeout);
    const text = typeof response.content === "string" ? response.content : "";
    const cleaned = stripThinking(text);

    if (cleaned.includes("LGTM")) return finalText;
    if (cleaned.length > 10) return cleaned;
  } catch (err) {
    console.log("[self-reflect] Error:", err.message);
  }
  return finalText;
}

/**
 * Agent loop — calls LLM with tools, executes commands in parallel, feeds results back.
 *
 * @param {BaseMessage[]} messages - Full message array (system + history)
 * @param {object} callbacks
 * @param {(text: string) => void} callbacks.onTextChunk - streaming text
 * @param {(name: string, args: object) => Promise<any>} callbacks.onToolCall - tool invoked
 * @param {(sentMsg: any, name: string, output: string) => Promise<void>} callbacks.onToolResult - result ready
 * @param {(cmd: string) => Promise<boolean>} callbacks.onConfirmNeeded - wait for user approval
 * @param {(role: string, entry: object) => void} callbacks.onAppendMessage - persist message to session
 * @returns {Promise<string>} Final text response
 */
async function agentLoop(messages, callbacks) {
  // Dynamic tool discovery: start with core schemas (just tool_search when threshold active),
  // then inject discovered tool schemas after tool_search calls.
  const discoveredTools = new Set();
  let toolIterationCount = 0;

  function buildToolList() {
    const core = getAllSchemas();
    const extra = [...discoveredTools]
      .map((name) => getSchemaByName(name))
      .filter((s) => s && !core.some((c) => c.function.name === s.function.name));
    return [...core, ...extra];
  }

  for (let iteration = 0; iteration < MAX_TOOL_ITERATIONS; iteration++) {
    const tools = buildToolList();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 300_000);

    let response;
    try {
      const compressedMessages = compressContext(messages);
      response = await invokeWithRetry(llm, compressedMessages, {
        tools,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeout);
    }

    // Extract text content, stripping <think> blocks from Qwen3
    const rawContent =
      typeof response.content === "string"
        ? response.content
        : Array.isArray(response.content)
          ? response.content
              .filter((c) => c.type === "text")
              .map((c) => c.text)
              .join("")
          : "";
    const textContent = stripThinking(rawContent);

    const toolCalls = response.tool_calls || [];

    // No tool calls — we're done, return the text
    if (toolCalls.length === 0) {
      let finalResult = textContent;
      if (toolIterationCount > 0) {
        finalResult = await selfReflect(llm, textContent, toolIterationCount);
      }
      if (finalResult) {
        callbacks.onTextChunk(finalResult);
      }
      return finalResult;
    }

    toolIterationCount++;

    // Push AIMessage with all tool_calls once
    const aiMsg = new AIMessage({
      content: textContent || "",
      tool_calls: toolCalls.map((tc) => ({
        id: tc.id,
        name: tc.name,
        args: tc.args,
      })),
    });
    messages.push(aiMsg);

    callbacks.onAppendMessage("assistant", {
      role: "assistant",
      content: "",
      tool_calls: toolCalls.map((tc) => ({
        id: tc.id,
        name: tc.name,
        args: tc.args,
      })),
    });

    // Process tool calls in parallel
    const results = await Promise.all(
      toolCalls.map(async (toolCall) => {
        const sentMsg = await callbacks.onToolCall(toolCall.name, toolCall.args);
        let toolResult;

        const handler = getHandler(toolCall.name);
        if (handler) {
          toolResult = await handler(toolCall.args || {}, callbacks);
        } else {
          toolResult = `Unknown tool: ${toolCall.name}`;
        }

        await callbacks.onToolResult(sentMsg, toolCall.name, toolResult);
        return { toolCall, toolResult };
      })
    );

    // Push all ToolMessages after parallel completion
    for (const { toolCall, toolResult } of results) {
      messages.push(new ToolMessage({ content: toolResult, tool_call_id: toolCall.id }));
      callbacks.onAppendMessage("tool", {
        role: "tool",
        content: toolResult,
        tool_call_id: toolCall.id,
      });

      // Dynamic discovery: after tool_search, inject found tool schemas for next iteration
      if (toolCall.name === "tool_search") {
        const query = toolCall.args?.query || "";
        if (query.trim()) {
          searchTools(query).forEach((r) => discoveredTools.add(r.name));
        } else {
          // Empty query = list all — activate everything
          const { getAllSchemasUnfiltered } = require("./tools");
          getAllSchemasUnfiltered().forEach((s) => discoveredTools.add(s.function.name));
        }
      }
    }
  }

  return "(max tool iterations reached)";
}

module.exports = { streamResponse, agentLoop };
