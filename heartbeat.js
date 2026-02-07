/**
 * heartbeat.js -- Proactive check-ins via cron
 * Creates a special recurring cron job that triggers LLM-based check-ins.
 */

const fs = require("fs");
const path = require("path");
const { mdToTelegramHtml } = require("./format");

const HEARTBEAT_INTERVAL = parseInt(process.env.HEARTBEAT_INTERVAL_MIN || "30", 10);
const HEARTBEAT_CHAT_ID = process.env.HEARTBEAT_CHAT_ID || "";
const HEARTBEAT_FILE = path.join(__dirname, "HEARTBEAT.md");

let botApi = null;

async function heartbeatTick() {
  if (!botApi || !HEARTBEAT_CHAT_ID) return;

  let instructions = "Check if there are any scheduled tasks due, pending reminders, or system health issues to report. If everything is fine, respond with exactly: HEARTBEAT_OK";

  // Load custom heartbeat instructions if available
  if (fs.existsSync(HEARTBEAT_FILE)) {
    try {
      instructions = fs.readFileSync(HEARTBEAT_FILE, "utf-8").trim();
    } catch {}
  }

  try {
    const { ChatOpenAI } = require("@langchain/openai");
    const { SystemMessage, HumanMessage } = require("@langchain/core/messages");

    const LLAMA_URL = process.env.LLAMA_URL || "http://127.0.0.1:8080";
    const llm = new ChatOpenAI({
      openAIApiKey: "sk-local",
      configuration: { baseURL: `${LLAMA_URL}/v1` },
    });

    const response = await llm.invoke([
      new SystemMessage("You are Kronos, a proactive AI assistant. Respond concisely."),
      new HumanMessage(instructions),
    ]);

    const text = typeof response.content === "string" ? response.content : "";
    const stripped = text.replace(/<think>[\s\S]*?<\/think>/g, "").replace(/<\/?think>/g, "").trim();

    // If the response is HEARTBEAT_OK, stay silent
    if (stripped.includes("HEARTBEAT_OK")) return;

    // Otherwise, send the check-in message
    if (stripped) {
      const html = mdToTelegramHtml(stripped);
      try {
        await botApi.sendMessage(HEARTBEAT_CHAT_ID, html, { parse_mode: "HTML" });
      } catch {
        // Fall back to plain text
        await botApi.sendMessage(HEARTBEAT_CHAT_ID, stripped);
      }
    }
  } catch (err) {
    console.error("[heartbeat] Error:", err.message);
  }
}

function initHeartbeat(api) {
  botApi = api;

  if (!HEARTBEAT_CHAT_ID) {
    console.log("[heartbeat] HEARTBEAT_CHAT_ID not set. Heartbeat disabled.");
    return;
  }

  try {
    const Cron = require("croner");
    const pattern = `*/${HEARTBEAT_INTERVAL} * * * *`;
    new Cron(pattern, { timezone: "UTC" }, () => heartbeatTick());
    console.log(`[heartbeat] Scheduled every ${HEARTBEAT_INTERVAL} minutes for chat ${HEARTBEAT_CHAT_ID}`);
  } catch {
    console.log("[heartbeat] croner not installed. Heartbeat disabled.");
  }
}

module.exports = { initHeartbeat, heartbeatTick };
