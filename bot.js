require("dotenv").config();
const fs = require("fs");
const path = require("path");
const { Bot, InlineKeyboard, InputFile } = require("grammy");
const { SystemMessage } = require("@langchain/core/messages");
const { resolveSessionKey, getSession, appendMessage, clearSession, wipeSession, trackMessageId } = require("./session");
const { agentLoop } = require("./llm");
const { isAllowed, isAdmin } = require("./auth");
const { loadMemory, addMemory, removeMemory, clearMemory, getMemoryForPrompt, autoRemember } = require("./memory");
const { initCron, activeJobs } = require("./cron");
const { initHeartbeat } = require("./heartbeat");
const { loadSkills, buildSkillsPromptSection } = require("./skills");
const { mdToTelegramHtml, safeSend, safeEdit, chunkMessage, escapeHtml } = require("./format");
const { listProcesses } = require("./terminal");
const { version } = require("./package.json");

// Voice (conditional — only loaded when VOICE_ENABLED=true)
const VOICE_ENABLED = process.env.VOICE_ENABLED === "true";
let convertToWav, transcribe;
if (VOICE_ENABLED) {
  ({ convertToWav, transcribe } = require("./voice"));
}

// --- Config ---
const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const SYSTEM_PROMPT =
  process.env.SYSTEM_PROMPT ||
  "You are Kronos, a helpful AI assistant. Be concise and direct.";
const EDIT_INTERVAL_MS = 1000;
const REACTIONS_ENABLED = process.env.REACTIONS_ENABLED !== "false";
const PROGRESS_CARDS_ENABLED = process.env.PROGRESS_CARDS_ENABLED !== "false";
const INLINE_KEYBOARDS_ENABLED = process.env.INLINE_KEYBOARDS_ENABLED !== "false";
const SUMMARIZE_ON_CLEAR = process.env.SUMMARIZE_ON_CLEAR === "true";
const startTime = Date.now();

if (!TOKEN) {
  console.error("Error: Set TELEGRAM_BOT_TOKEN in .env");
  process.exit(1);
}

const bot = new Bot(TOKEN);

// --- Pending confirmations for dangerous commands ---
// Map<confirmId, { resolve: Function, timeout: NodeJS.Timeout }>
const pendingConfirmations = new Map();

function buildSystemPrompt(basePrompt, memoryContent, userMessage) {
  let text = basePrompt;

  // Tool discovery instructions
  text +=
    "\n\n## Environment\n" +
    "You are running on a real Linux machine. You have FULL permission to run commands, access files, search the web, and use all tools. " +
    "Never refuse to use a tool or say you \"can't\" — you can. Act on requests directly.\n\n" +
    "## Tool Discovery (CRITICAL)\n" +
    "Your tools are loaded dynamically. You only start with `tool_search`. " +
    "You MUST call `tool_search` FIRST before doing anything that requires a tool. " +
    "Do NOT generate a text response first — call tool_search immediately as your first action.\n\n" +
    "Workflow: 1) Call tool_search with a keyword. 2) The tool becomes available. 3) Call the tool.\n\n" +
    "Keywords for tool_search:\n" +
    "- \"command\" — Run bash commands, manage processes\n" +
    "- \"file\" — Read, write, edit files\n" +
    "- \"web\" — Search the web, fetch pages, send images\n" +
    "- \"schedule\" — Cron jobs and scheduled tasks\n" +
    "- \"delegate\" — Spawn sub-agents";

  // Browser tools (conditional)
  if (process.env.BROWSER_ENABLED === "true") {
    text += "\n- \"browser\" — Browse pages, click, type, screenshot";
  }

  // Voice tools (conditional)
  if (VOICE_ENABLED) {
    text += "\n- \"voice\" — Send voice message replies";
  }

  text +=
    "\n\n## Tips\n" +
    "- Long commands (>30s): use background=true, poll with check_process (supports wait param).\n" +
    "- Claude Code: run as background process, poll with wait=20 until done.";

  if (VOICE_ENABLED) {
    text +=
      "\n\n## Voice\n" +
      "When the user sends a voice message, their speech is transcribed to text.\n" +
      "You can respond with a voice message using the voice_reply tool.\n" +
      "Use voice_reply when the user sent a voice message or explicitly requests voice output.";
  }

  // Skills (progressive disclosure)
  const skillsSection = buildSkillsPromptSection(userMessage);
  if (skillsSection) text += skillsSection;

  // Memory
  if (memoryContent) text += "\n\n## Long-term Memory\n" + memoryContent;

  return text;
}

// /userid — available to everyone, before auth middleware
bot.command("userid", async (ctx) => {
  const key = resolveSessionKey(ctx);
  trackMessageId(key, ctx.message.message_id);
  const userId = ctx.from?.id;
  const reply = await ctx.reply(`Your Telegram user ID: ${userId || "unknown"}`);
  trackMessageId(key, reply.message_id);
});

// Auth middleware — silently drops non-allowed users
bot.use(async (ctx, next) => {
  const userId = ctx.from?.id;
  if (!userId) return;
  if (isAllowed(userId)) await next();
});

// --- Callback query handler for inline keyboard confirmations ---
bot.callbackQuery(/^cmd_(allow|deny)_(.+)$/, async (ctx) => {
  const [_, action, confirmId] = ctx.match;
  const pending = pendingConfirmations.get(confirmId);
  if (!pending) {
    try { await ctx.answerCallbackQuery("Expired."); } catch {}
    return;
  }
  clearTimeout(pending.timeout);
  pendingConfirmations.delete(confirmId);
  pending.resolve(action === "allow");
  try { await ctx.answerCallbackQuery(action === "allow" ? "Approved." : "Denied."); } catch {}
  try {
    await ctx.editMessageText(
      action === "allow" ? "✅ Command approved" : "❌ Command denied"
    );
  } catch {}
});

// /start
bot.command("start", async (ctx) => {
  const key = resolveSessionKey(ctx);
  trackMessageId(key, ctx.message.message_id);
  const reply = await safeSend(ctx,
    `<b>Hey! I'm Kronos v${version}</b> — powered by a local LLM.\n\n` +
      "<b>Commands:</b>\n" +
      "/clear — Reset conversation context\n" +
      "/wipe — Clear context and delete messages\n" +
      "/remember — Save a fact to memory\n" +
      "/forget — Remove matching memory entries\n" +
      "/memory — Display current memory\n" +
      "/skills — List available skills\n" +
      "/status — Show system status\n" +
      "/userid — Show your Telegram user ID\n\n" +
      "I can search the web, read/write files, schedule tasks, browse pages, and more!" +
      (VOICE_ENABLED ? "\n\nVoice messages are enabled — send me a voice message and I'll transcribe and respond!" : "")
  );
  trackMessageId(key, reply.message_id);
});

// /clear — append clear marker, reset context, leave Telegram messages intact
bot.command("clear", async (ctx) => {
  const key = resolveSessionKey(ctx);
  trackMessageId(key, ctx.message.message_id);

  if (SUMMARIZE_ON_CLEAR) {
    try {
      const { clearSessionWithSummary } = require("./context");
      const summary = await clearSessionWithSummary(key);
      if (summary) {
        const reply = await safeSend(ctx, `Context cleared. Summary saved to memory.\n\n<i>${escapeHtml(summary)}</i>`);
        trackMessageId(key, reply.message_id);
        return;
      }
    } catch (err) {
      console.error("[clear] Summarization failed:", err.message);
    }
  }

  clearSession(key);
  const reply = await safeSend(ctx, "Context cleared. Messages preserved.");
  trackMessageId(key, reply.message_id);
});

// /wipe — delete tracked Telegram messages, then wipe JSONL file
bot.command("wipe", async (ctx) => {
  const key = resolveSessionKey(ctx);
  const messageIds = await wipeSession(key);

  // Also delete the /wipe command message itself
  const ids = [...messageIds, ctx.message.message_id];

  let deleted = 0;
  const batches = [];
  for (let i = 0; i < ids.length; i += 100) {
    batches.push(ids.slice(i, i + 100));
  }

  for (const batch of batches) {
    if (batch.length > 1) {
      try {
        await ctx.api.raw.deleteMessages({
          chat_id: ctx.chat.id,
          message_ids: batch,
        });
        deleted += batch.length;
        continue;
      } catch {
        // Fall back to individual deletes
      }
    }
    for (const msgId of batch) {
      try {
        await ctx.api.deleteMessage(ctx.chat.id, msgId);
        deleted++;
      } catch {
        // Message may be too old (>48h) or already deleted
      }
    }
  }

  const report = await safeSend(ctx,
    `Wiped. Deleted ${deleted} message(s), context cleared.`
  );
  setTimeout(async () => {
    try {
      await ctx.api.deleteMessage(ctx.chat.id, report.message_id);
    } catch {}
  }, 3000);
});

// /remember <text> — append to long-term memory
bot.command("remember", async (ctx) => {
  const key = resolveSessionKey(ctx);
  trackMessageId(key, ctx.message.message_id);
  const text = ctx.match;
  if (!text?.trim()) {
    const reply = await safeSend(ctx, "Usage: /remember &lt;fact to save&gt;\nExample: /remember I prefer dark mode");
    trackMessageId(key, reply.message_id);
    return;
  }
  addMemory(text);
  const reply = await safeSend(ctx, `Remembered: "<i>${escapeHtml(text.trim())}</i>"`);
  trackMessageId(key, reply.message_id);
});

// /forget [text] — no arg: show memory; with arg: remove matching lines
bot.command("forget", async (ctx) => {
  const key = resolveSessionKey(ctx);
  trackMessageId(key, ctx.message.message_id);
  const text = ctx.match;
  if (!text?.trim()) {
    const content = loadMemory();
    let reply;
    if (!content.trim()) {
      reply = await safeSend(ctx, "Memory is empty.");
    } else {
      const display = content.length > 4000 ? content.slice(0, 4000) + "\n...(truncated)" : content;
      reply = await safeSend(ctx, `<b>Current memory:</b>\n\n${escapeHtml(display)}`);
    }
    trackMessageId(key, reply.message_id);
    return;
  }
  const count = removeMemory(text);
  let reply;
  if (count > 0) {
    reply = await safeSend(ctx, `Removed ${count} memory entr${count === 1 ? "y" : "ies"} matching "<i>${escapeHtml(text.trim())}</i>".`);
  } else {
    reply = await safeSend(ctx, `No memory entries found matching "<i>${escapeHtml(text.trim())}</i>".`);
  }
  trackMessageId(key, reply.message_id);
});

// /memory — display current memory
bot.command("memory", async (ctx) => {
  const key = resolveSessionKey(ctx);
  trackMessageId(key, ctx.message.message_id);
  const content = loadMemory();
  let reply;
  if (!content.trim()) {
    reply = await safeSend(ctx, "Memory is empty.");
  } else {
    const display = content.length > 4000 ? content.slice(0, 4000) + "\n...(truncated)" : content;
    reply = await safeSend(ctx, `<b>Long-term memory:</b>\n\n${escapeHtml(display)}`);
  }
  trackMessageId(key, reply.message_id);
});

// /skills — list loaded skills
bot.command("skills", async (ctx) => {
  const key = resolveSessionKey(ctx);
  trackMessageId(key, ctx.message.message_id);
  const skills = loadSkills();
  let reply;
  if (skills.length === 0) {
    reply = await safeSend(ctx, "No skills loaded.");
  } else {
    const list = skills.map((s) => `- <b>${escapeHtml(s.name)}</b>: ${escapeHtml(s.description)}`).join("\n");
    reply = await safeSend(ctx, `<b>Loaded skills:</b>\n\n${list}`);
  }
  trackMessageId(key, reply.message_id);
});

// Handle photos — save and process caption as text
bot.on("message:photo", async (ctx) => {
  const key = resolveSessionKey(ctx);
  trackMessageId(key, ctx.message.message_id);

  try {
    // Get highest resolution photo
    const photo = ctx.message.photo.at(-1);
    const file = await ctx.api.getFile(photo.file_id);

    // Download and save
    const mediaDir = path.join(__dirname, "data", "media");
    if (!fs.existsSync(mediaDir)) fs.mkdirSync(mediaDir, { recursive: true });
    const filename = `photo-${Date.now()}-${file.file_unique_id}.jpg`;
    const filepath = path.join(mediaDir, filename);

    const fileUrl = `https://api.telegram.org/file/bot${process.env.TELEGRAM_BOT_TOKEN}/${file.file_path}`;
    const response = await fetch(fileUrl);
    const buffer = Buffer.from(await response.arrayBuffer());
    fs.writeFileSync(filepath, buffer);

    // Build text context from caption
    const caption = ctx.message.caption || "";
    const userText = caption
      ? `[User sent an image: ${filename}] ${caption}`
      : `[User sent an image: ${filename}]`;

    // Process as text message through agent loop
    appendMessage(key, {
      role: "user",
      content: userText,
      msgId: ctx.message.message_id,
    });

    // Typing indicator
    try { await ctx.replyWithChatAction("typing"); } catch {}
    const typingInterval = setInterval(async () => {
      try { await ctx.replyWithChatAction("typing"); } catch {}
    }, 4500);

    // Reaction on receive
    if (REACTIONS_ENABLED) try { await ctx.react("👀"); } catch {}

    const session = await getSession(key);
    const memoryContent = await getMemoryForPrompt(userText);
    const systemText = buildSystemPrompt(SYSTEM_PROMPT, memoryContent, userText);
    const messages = [new SystemMessage(systemText), ...session.messages];

    const sent = await ctx.reply("...");
    let finalTextAccum = "";
    let lastEdit = 0;

    const editPlaceholder = async () => {
      if (!finalTextAccum) return;
      const htmlText = mdToTelegramHtml(finalTextAccum);
      const chunks = chunkMessage(htmlText);
      await safeEdit(ctx, ctx.chat.id, sent.message_id, chunks[0]);
    };

    const callbacks = {
      onTextChunk: (text) => {
        finalTextAccum += text;
        const now = Date.now();
        if (now - lastEdit >= EDIT_INTERVAL_MS) {
          lastEdit = now;
          editPlaceholder();
        }
      },
      onToolCall: async () => ({ message_id: 0, _startTime: Date.now() }),
      onToolResult: async () => {},
      onConfirmNeeded: async () => false,
      onAppendMessage: (role, entry) => appendMessage(key, entry),
      chatId: ctx.chat.id,
      onSendImage: async (source, captionText, type) => {
        if (type === "url") await ctx.replyWithPhoto(source, { caption: captionText || undefined });
        else await ctx.replyWithPhoto(new InputFile(source), { caption: captionText || undefined });
      },
      onSendVoice: VOICE_ENABLED
        ? async (oggPath) => {
            const sentVoice = await ctx.replyWithVoice(new InputFile(oggPath));
            trackMessageId(key, sentVoice.message_id);
          }
        : undefined,
    };

    try {
      const finalText = await agentLoop(messages, callbacks);
      if (finalText || finalTextAccum) {
        finalTextAccum = finalText || finalTextAccum;
        const htmlText = mdToTelegramHtml(finalTextAccum);
        const chunks = chunkMessage(htmlText);
        await safeEdit(ctx, ctx.chat.id, sent.message_id, chunks[0]);
        for (let i = 1; i < chunks.length; i++) {
          const extra = await safeSend(ctx, chunks[i]);
          trackMessageId(key, extra.message_id);
        }
        if (finalTextAccum && finalTextAccum !== "(max tool iterations reached)") {
          appendMessage(key, { role: "assistant", content: finalTextAccum, msgId: sent.message_id });
        }
      } else {
        await safeEdit(ctx, ctx.chat.id, sent.message_id, "(empty response)");
      }
      // Success reaction
      if (REACTIONS_ENABLED) try { await ctx.api.setMessageReaction(ctx.chat.id, ctx.message.message_id, [{ type: "emoji", emoji: "👍" }]); } catch {}
    } catch (innerErr) {
      if (REACTIONS_ENABLED) try { await ctx.api.setMessageReaction(ctx.chat.id, ctx.message.message_id, [{ type: "emoji", emoji: "😢" }]); } catch {}
      throw innerErr;
    } finally {
      clearInterval(typingInterval);
    }
  } catch (err) {
    console.error("Photo handler error:", err.message);
    try { await safeSend(ctx, "Failed to process image."); } catch {}
  }
});

// --- /status command ---
bot.command("status", async (ctx) => {
  const key = resolveSessionKey(ctx);
  trackMessageId(key, ctx.message.message_id);

  const lines = [];
  const uptimeSec = Math.floor((Date.now() - startTime) / 1000);
  const uptimeH = Math.floor(uptimeSec / 3600);
  const uptimeM = Math.floor((uptimeSec % 3600) / 60);

  // LLM health check
  const LLAMA_URL = process.env.LLAMA_URL || "http://127.0.0.1:8080";
  let llmStatus = "unknown";
  let modelName = "unknown";
  try {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(`${LLAMA_URL}/health`, { signal: controller.signal });
    clearTimeout(t);
    llmStatus = res.ok ? "healthy" : `unhealthy (${res.status})`;
  } catch { llmStatus = "unreachable"; }
  try {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(`${LLAMA_URL}/v1/models`, { signal: controller.signal });
    clearTimeout(t);
    if (res.ok) {
      const data = await res.json();
      modelName = data?.data?.[0]?.id || "unknown";
    }
  } catch {}

  lines.push(`<b>Kronos v${version} Status</b>`);
  lines.push(`<b>LLM:</b> ${escapeHtml(llmStatus)}`);
  lines.push(`<b>Model:</b> ${escapeHtml(modelName)}`);

  // Memory
  const memContent = loadMemory();
  const memLines = memContent.trim() ? memContent.trim().split("\n").length : 0;
  lines.push(`<b>Memory:</b> ${memLines} entries, ${memContent.length} chars`);

  // Cron
  lines.push(`<b>Cron jobs:</b> ${activeJobs.size} active`);

  // Session
  const session = await getSession(key);
  lines.push(`<b>Session:</b> ${session.messages.length} messages`);

  // Processes
  const procs = listProcesses();
  lines.push(`<b>Processes:</b> ${procs.length} running`);

  // Voice services
  if (VOICE_ENABLED) {
    let whisperStatus = "unknown", ttsStatus = "unknown";
    try {
      const c1 = new AbortController(); const t1 = setTimeout(() => c1.abort(), 3000);
      const r1 = await fetch(`${process.env.WHISPER_URL || "http://127.0.0.1:8090"}/health`, { signal: c1.signal });
      clearTimeout(t1); whisperStatus = r1.ok ? "healthy" : `unhealthy (${r1.status})`;
    } catch { whisperStatus = "unreachable"; }
    try {
      const c2 = new AbortController(); const t2 = setTimeout(() => c2.abort(), 3000);
      const r2 = await fetch(`${process.env.TTS_URL || "http://127.0.0.1:8091"}/health`, { signal: c2.signal });
      clearTimeout(t2); ttsStatus = r2.ok ? "healthy" : `unhealthy (${r2.status})`;
    } catch { ttsStatus = "unreachable"; }
    lines.push(`<b>Whisper STT:</b> ${escapeHtml(whisperStatus)}`);
    lines.push(`<b>Qwen3 TTS:</b> ${escapeHtml(ttsStatus)}`);
  }

  // Uptime
  lines.push(`<b>Uptime:</b> ${uptimeH}h ${uptimeM}m`);

  const reply = await safeSend(ctx, lines.join("\n"));
  trackMessageId(key, reply.message_id);
});

// --- Progress card helpers ---
const TOOL_LABELS = {
  execute_command: (args) => `Running: ${(args.command || "").slice(0, 80)}`,
  check_process: (args) => `Polling process ${args.process_id || ""}`,
  kill_process: (args) => `Killing process ${(args.process_id || "").slice(0, 40)}`,
  send_input: (args) => `Sending input to ${args.process_id || ""}`,
  list_processes: () => "Listing processes",
  read_file: (args) => `Reading: ${(args.path || "").slice(0, 80)}`,
  write_file: (args) => `Writing: ${(args.path || "").slice(0, 80)}`,
  edit_file: (args) => `Editing: ${(args.path || "").slice(0, 80)}`,
  list_files: (args) => `Listing: ${(args.path || "").slice(0, 80)}`,
  web_search: (args) => `Searching: ${(args.query || "").slice(0, 80)}`,
  web_fetch: (args) => `Fetching: ${(args.url || "").slice(0, 80)}`,
  send_image: () => "Sending image",
  schedule_task: (args) => `Scheduling: ${args.name || "task"}`,
  list_schedules: () => "Listing schedules",
  delete_schedule: (args) => `Deleting schedule ${args.id || ""}`,
  web_browse: (args) => `Browsing: ${(args.url || "").slice(0, 80)}`,
  web_click: (args) => `Clicking: ${args.ref || ""}`,
  web_type: (args) => `Typing into: ${args.ref || ""}`,
  web_screenshot: () => "Taking screenshot",
  delegate_task: () => "Delegating task",
  tool_search: (args) => `Searching tools: ${(args.query || "").slice(0, 40)}`,
  voice_reply: (args) => `Speaking: ${(args.text || "").slice(0, 60)}`,
};

function getToolLabel(name, args) {
  const fn = TOOL_LABELS[name];
  return fn ? fn(args) : name;
}

function renderProgressCard(steps) {
  return steps.map((s) => {
    const icon = s.status === "done" ? "✅" : s.status === "running" ? "⏳" : "⬜";
    const elapsed = s.elapsed ? ` (${s.elapsed}s)` : "";
    return `${icon} ${escapeHtml(s.label)}${elapsed}`;
  }).join("\n");
}

/**
 * Build post-response inline keyboard based on tools used.
 */
function buildPostResponseKeyboard(toolNames, responseId) {
  if (!INLINE_KEYBOARDS_ENABLED) return null;
  const kb = new InlineKeyboard();
  kb.text("💾 Save to memory", `action_remember_${responseId}`);
  if (toolNames.includes("web_search")) {
    kb.text("🔍 Search more", `action_search_more_${responseId}`);
  }
  return kb;
}

// --- Callback handlers for inline post-response keyboards ---
bot.callbackQuery(/^action_remember_(.+)$/, async (ctx) => {
  try {
    // Get the message text from the callback query message
    const text = ctx.callbackQuery.message?.text;
    if (text) {
      addMemory(text.slice(0, 500));
      await ctx.answerCallbackQuery("Saved to memory!");
    } else {
      await ctx.answerCallbackQuery("No text to save.");
    }
    // Remove keyboard
    try { await ctx.editMessageReplyMarkup({ reply_markup: undefined }); } catch {}
  } catch { try { await ctx.answerCallbackQuery("Failed to save."); } catch {} }
});

bot.callbackQuery(/^action_search_more_(.+)$/, async (ctx) => {
  try {
    await ctx.answerCallbackQuery("Send a follow-up message to search more.");
    try { await ctx.editMessageReplyMarkup({ reply_markup: undefined }); } catch {}
  } catch {}
});

// Handle voice messages — transcribe and process as text
if (VOICE_ENABLED) {
  bot.on("message:voice", async (ctx) => {
    const key = resolveSessionKey(ctx);
    trackMessageId(key, ctx.message.message_id);

    // React with eyes
    if (REACTIONS_ENABLED) try { await ctx.react("👀"); } catch {}

    // Typing indicator
    try { await ctx.replyWithChatAction("typing"); } catch {}
    const typingInterval = setInterval(async () => {
      try { await ctx.replyWithChatAction("typing"); } catch {}
    }, 4500);

    try {
      // Download voice file
      const voice = ctx.message.voice;
      const file = await ctx.api.getFile(voice.file_id);
      const mediaDir = path.join(__dirname, "data", "media");
      if (!fs.existsSync(mediaDir)) fs.mkdirSync(mediaDir, { recursive: true });

      const ogaPath = path.join(mediaDir, `voice-${Date.now()}-${file.file_unique_id}.oga`);
      const wavPath = ogaPath.replace(".oga", ".wav");

      const fileUrl = `https://api.telegram.org/file/bot${process.env.TELEGRAM_BOT_TOKEN}/${file.file_path}`;
      const response = await fetch(fileUrl);
      const buffer = Buffer.from(await response.arrayBuffer());
      fs.writeFileSync(ogaPath, buffer);

      // Convert to WAV and transcribe
      convertToWav(ogaPath, wavPath);
      const transcript = await transcribe(wavPath);

      // Clean up audio files
      try { fs.unlinkSync(ogaPath); fs.unlinkSync(wavPath); } catch {}

      if (!transcript) {
        await safeSend(ctx, "Could not transcribe the voice message.");
        clearInterval(typingInterval);
        return;
      }

      // Show transcript to user
      const transcriptMsg = await safeSend(ctx, `<i>Transcript:</i> ${escapeHtml(transcript)}`);
      trackMessageId(key, transcriptMsg.message_id);

      // Append to session and run agent loop (same as text handler)
      const userText = `[Voice message] ${transcript}`;
      appendMessage(key, { role: "user", content: userText, msgId: ctx.message.message_id });

      const session = await getSession(key);
      const memoryContent = await getMemoryForPrompt(transcript);
      const systemText = buildSystemPrompt(SYSTEM_PROMPT, memoryContent, transcript);
      const messages = [new SystemMessage(systemText), ...session.messages];

      // Send placeholder
      const sent = await ctx.reply("...");
      let finalTextAccum = "";
      let lastEdit = 0;
      const toolMsgIds = [];
      const toolNamesUsed = [];
      const pollMsgMap = new Map();
      const progressSteps = [];
      let progressMsgId = null;
      let lastProgressEdit = 0;

      const editPlaceholder = async () => {
        if (!finalTextAccum) return;
        try {
          await ctx.api.editMessageText(ctx.chat.id, sent.message_id, finalTextAccum);
        } catch {}
      };

      const updateProgressCard = async () => {
        if (!PROGRESS_CARDS_ENABLED || progressSteps.length === 0) return;
        const now = Date.now();
        if (now - lastProgressEdit < 500) return;
        lastProgressEdit = now;
        const cardText = renderProgressCard(progressSteps);
        try {
          if (progressMsgId) {
            await safeEdit(ctx, ctx.chat.id, progressMsgId, cardText);
          } else {
            const msg = await safeSend(ctx, cardText);
            progressMsgId = msg.message_id;
            trackMessageId(key, progressMsgId);
            toolMsgIds.push(progressMsgId);
          }
        } catch {}
      };

      const callbacks = {
        onTextChunk: (text) => {
          finalTextAccum += text;
          const now = Date.now();
          if (now - lastEdit >= EDIT_INTERVAL_MS) {
            lastEdit = now;
            editPlaceholder();
          }
        },
        onToolCall: async (name, args) => {
          if (!toolNamesUsed.includes(name)) toolNamesUsed.push(name);
          const processId = args.process_id || "";
          if (name === "check_process" && pollMsgMap.has(processId)) {
            const entry = pollMsgMap.get(processId);
            entry.pollCount++;
            const elapsed = ((Date.now() - entry.startTime) / 1000).toFixed(0);
            const step = progressSteps.find(s => s.id === `poll_${processId}`);
            if (step) { step.label = `Polling process ${processId} (${entry.pollCount}x, ${elapsed}s)`; updateProgressCard(); }
            return { message_id: entry.msgId || 0, _startTime: entry.startTime, _reused: true };
          }
          const label = getToolLabel(name, args);
          if (PROGRESS_CARDS_ENABLED) {
            const stepId = name === "check_process" ? `poll_${processId}` : `step_${progressSteps.length}`;
            progressSteps.push({ id: stepId, label, status: "running", startTime: Date.now() });
            await updateProgressCard();
            if (name === "check_process") pollMsgMap.set(processId, { pollCount: 1, startTime: Date.now() });
            return { _stepId: stepId, _startTime: Date.now() };
          }
          const msg = await safeSend(ctx, `🔧 ${escapeHtml(label)}`);
          trackMessageId(key, msg.message_id);
          toolMsgIds.push(msg.message_id);
          msg._startTime = Date.now();
          if (name === "check_process") pollMsgMap.set(processId, { msgId: msg.message_id, pollCount: 1, startTime: Date.now() });
          return msg;
        },
        onToolResult: async (sentMsg, name, output) => {
          if (!sentMsg || sentMsg._reused) return;
          const elapsed = ((Date.now() - (sentMsg._startTime || Date.now())) / 1000).toFixed(1);
          if (PROGRESS_CARDS_ENABLED && sentMsg._stepId) {
            const step = progressSteps.find(s => s.id === sentMsg._stepId);
            if (step) { step.status = "done"; step.elapsed = elapsed; await updateProgressCard(); }
            return;
          }
          try { await ctx.api.editMessageText(ctx.chat.id, sentMsg.message_id, `🔧 Done (${elapsed}s)`); } catch {}
        },
        onConfirmNeeded: (cmd) =>
          new Promise((resolve) => {
            const confirmId = `${ctx.chat.id}_${Date.now()}`;
            const keyboard = new InlineKeyboard()
              .text("✅ Allow", `cmd_allow_${confirmId}`)
              .text("❌ Deny", `cmd_deny_${confirmId}`);
            const cmdDisplay = cmd.length > 300 ? cmd.slice(0, 300) + "..." : cmd;
            safeSend(ctx, `⚠️ <b>Dangerous command:</b>\n<pre>${escapeHtml(cmdDisplay)}</pre>`, { reply_markup: keyboard })
              .then((msg) => trackMessageId(key, msg.message_id)).catch(() => {});
            const timeout = setTimeout(() => { pendingConfirmations.delete(confirmId); resolve(false); }, 60_000);
            pendingConfirmations.set(confirmId, { resolve, timeout });
          }),
        onAppendMessage: (role, entry) => appendMessage(key, entry),
        chatId: ctx.chat.id,
        onSendImage: async (source, caption, type) => {
          if (type === "url") await ctx.replyWithPhoto(source, { caption: caption || undefined });
          else await ctx.replyWithPhoto(new InputFile(source), { caption: caption || undefined });
        },
        onSendVoice: async (oggPath) => {
          const sentVoice = await ctx.replyWithVoice(new InputFile(oggPath));
          trackMessageId(key, sentVoice.message_id);
        },
      };

      try {
        const finalText = await agentLoop(messages, callbacks);
        if (finalText || finalTextAccum) {
          const displayText = finalText || finalTextAccum;
          finalTextAccum = displayText;
          const htmlText = mdToTelegramHtml(finalTextAccum);
          const chunks = chunkMessage(htmlText);
          await safeEdit(ctx, ctx.chat.id, sent.message_id, chunks[0]);
          for (let i = 1; i < chunks.length; i++) {
            const extra = await safeSend(ctx, chunks[i]);
            trackMessageId(key, extra.message_id);
          }
          if (displayText && displayText !== "(max tool iterations reached)") {
            appendMessage(key, { role: "assistant", content: displayText, msgId: sent.message_id });
          }
          const responseId = `${ctx.chat.id}_${sent.message_id}`;
          const keyboard = buildPostResponseKeyboard(toolNamesUsed, responseId);
          if (keyboard) {
            try { await ctx.api.editMessageReplyMarkup(ctx.chat.id, sent.message_id, { reply_markup: keyboard }); } catch {}
          }
          autoRemember(transcript).catch(() => {});
          if (toolMsgIds.length > 0) {
            setTimeout(async () => {
              for (const id of toolMsgIds) { try { await ctx.api.deleteMessage(ctx.chat.id, id); } catch {} }
            }, 3000);
          }
          if (REACTIONS_ENABLED) try { await ctx.api.setMessageReaction(ctx.chat.id, ctx.message.message_id, [{ type: "emoji", emoji: "👍" }]); } catch {}
        } else {
          await safeEdit(ctx, ctx.chat.id, sent.message_id, "(empty response)");
        }
      } catch (innerErr) {
        if (REACTIONS_ENABLED) try { await ctx.api.setMessageReaction(ctx.chat.id, ctx.message.message_id, [{ type: "emoji", emoji: "😢" }]); } catch {}
        console.error("Voice LLM error:", innerErr.message);
        let errorText;
        if (innerErr.message?.includes("ECONNREFUSED")) errorText = "LLM server is not reachable. Is llama.cpp running?";
        else if (innerErr.message?.includes("abort") || innerErr.message?.includes("timeout")) errorText = "Response timed out.";
        else errorText = `Error: ${escapeHtml(innerErr.message)}`;
        try { await safeEdit(ctx, ctx.chat.id, sent.message_id, errorText); } catch {}
      }
    } catch (err) {
      console.error("Voice handler error:", err.message);
      if (REACTIONS_ENABLED) try {
        await ctx.api.setMessageReaction(ctx.chat.id, ctx.message.message_id, [{ type: "emoji", emoji: "😢" }]);
      } catch {}
      await safeSend(ctx, `Voice processing error: ${escapeHtml(err.message)}`);
    } finally {
      clearInterval(typingInterval);
    }
  });
}

// Handle all text messages — agent loop with tool calling
bot.on("message:text", async (ctx) => {
  const key = resolveSessionKey(ctx);
  const session = await getSession(key);

  // Track + persist user message
  appendMessage(key, {
    role: "user",
    content: ctx.message.text,
    msgId: ctx.message.message_id,
  });

  // Typing indicator
  try { await ctx.replyWithChatAction("typing"); } catch {}
  const typingInterval = setInterval(async () => {
    try { await ctx.replyWithChatAction("typing"); } catch {}
  }, 4500);

  // Reaction on receive
  if (REACTIONS_ENABLED) try { await ctx.react("👀"); } catch {}

  // Build full message array for the LLM with memory + skills injection
  const memoryContent = await getMemoryForPrompt(ctx.message.text);
  const systemText = buildSystemPrompt(SYSTEM_PROMPT, memoryContent, ctx.message.text);
  const messages = [new SystemMessage(systemText), ...session.messages];

  // Send placeholder
  let sent;
  try {
    sent = await ctx.reply("...");
  } catch (err) {
    console.error("Failed to send placeholder:", err.message);
    clearInterval(typingInterval);
    return;
  }

  let finalTextAccum = "";
  let lastEdit = 0;
  const toolMsgIds = [];
  const toolNamesUsed = [];
  // Track polling messages per process to reuse instead of spamming
  const pollMsgMap = new Map(); // processId -> { msgId, pollCount, startTime }

  // Progress card state
  const progressSteps = [];
  let progressMsgId = null;
  let lastProgressEdit = 0;

  const editPlaceholder = async () => {
    if (!finalTextAccum) return;
    try {
      // During streaming, use plain text to avoid unclosed tag issues
      await ctx.api.editMessageText(ctx.chat.id, sent.message_id, finalTextAccum);
    } catch {
      // Edit fails if text is unchanged or message was deleted
    }
  };

  const updateProgressCard = async () => {
    if (!PROGRESS_CARDS_ENABLED || progressSteps.length === 0) return;
    const now = Date.now();
    if (now - lastProgressEdit < 500) return; // debounce
    lastProgressEdit = now;
    const cardText = renderProgressCard(progressSteps);
    try {
      if (progressMsgId) {
        await safeEdit(ctx, ctx.chat.id, progressMsgId, cardText);
      } else {
        const msg = await safeSend(ctx, cardText);
        progressMsgId = msg.message_id;
        trackMessageId(key, progressMsgId);
        toolMsgIds.push(progressMsgId);
      }
    } catch {}
  };

  // Agent loop callbacks
  const callbacks = {
    onTextChunk: (text) => {
      console.log(`[text] ${text.slice(0, 200)}`);
      finalTextAccum += text;
      const now = Date.now();
      if (now - lastEdit >= EDIT_INTERVAL_MS) {
        lastEdit = now;
        editPlaceholder();
      }
    },

    onToolCall: async (name, args) => {
      console.log(`[tool] ${name}(${JSON.stringify(args).slice(0, 300)})`);
      if (!toolNamesUsed.includes(name)) toolNamesUsed.push(name);
      const processId = args.process_id || "";

      // Reuse existing message for repeated check_process on same process
      if (name === "check_process" && pollMsgMap.has(processId)) {
        const entry = pollMsgMap.get(processId);
        entry.pollCount++;
        const elapsed = ((Date.now() - entry.startTime) / 1000).toFixed(0);
        // Update the existing progress step
        const step = progressSteps.find(s => s.id === `poll_${processId}`);
        if (step) {
          step.label = `Polling process ${processId} (${entry.pollCount}x, ${elapsed}s)`;
          updateProgressCard();
        }
        return { message_id: entry.msgId || 0, _startTime: entry.startTime, _reused: true };
      }

      const label = getToolLabel(name, args);

      if (PROGRESS_CARDS_ENABLED) {
        const stepId = name === "check_process" ? `poll_${processId}` : `step_${progressSteps.length}`;
        progressSteps.push({ id: stepId, label, status: "running", startTime: Date.now() });
        await updateProgressCard();

        if (name === "check_process") {
          pollMsgMap.set(processId, { pollCount: 1, startTime: Date.now() });
        }
        return { _stepId: stepId, _startTime: Date.now() };
      }

      // Fallback: individual tool messages (when progress cards disabled)
      const msg = await safeSend(ctx, `🔧 ${escapeHtml(label)}`);
      trackMessageId(key, msg.message_id);
      toolMsgIds.push(msg.message_id);
      msg._startTime = Date.now();

      if (name === "check_process") {
        pollMsgMap.set(processId, { msgId: msg.message_id, pollCount: 1, startTime: Date.now() });
      }

      return msg;
    },

    onToolResult: async (sentMsg, name, output) => {
      if (!sentMsg) return;
      if (sentMsg._reused) return;

      const elapsed = ((Date.now() - (sentMsg._startTime || Date.now())) / 1000).toFixed(1);

      if (PROGRESS_CARDS_ENABLED && sentMsg._stepId) {
        const step = progressSteps.find(s => s.id === sentMsg._stepId);
        if (step) {
          step.status = "done";
          step.elapsed = elapsed;
          await updateProgressCard();
        }
        return;
      }

      // Fallback: individual messages
      try {
        await ctx.api.editMessageText(ctx.chat.id, sentMsg.message_id, `🔧 Done (${elapsed}s)`);
      } catch {}
    },

    onConfirmNeeded: (cmd) =>
      new Promise((resolve) => {
        const confirmId = `${ctx.chat.id}_${Date.now()}`;
        const keyboard = new InlineKeyboard()
          .text("✅ Allow", `cmd_allow_${confirmId}`)
          .text("❌ Deny", `cmd_deny_${confirmId}`);
        const cmdDisplay = cmd.length > 300 ? cmd.slice(0, 300) + "..." : cmd;
        safeSend(ctx, `⚠️ <b>Dangerous command:</b>\n<pre>${escapeHtml(cmdDisplay)}</pre>`, {
          reply_markup: keyboard,
        })
          .then((msg) => trackMessageId(key, msg.message_id))
          .catch(() => {});
        const timeout = setTimeout(() => {
          pendingConfirmations.delete(confirmId);
          resolve(false); // auto-deny after 60s
        }, 60_000);
        pendingConfirmations.set(confirmId, { resolve, timeout });
      }),

    onAppendMessage: (role, entry) => {
      appendMessage(key, entry);
    },

    // Context for scheduling tools
    chatId: ctx.chat.id,

    // Image sending for send_image tool
    onSendImage: async (source, caption, type) => {
      if (type === "url") {
        await ctx.replyWithPhoto(source, { caption: caption || undefined });
      } else {
        await ctx.replyWithPhoto(new InputFile(source), { caption: caption || undefined });
      }
    },

    // Voice sending for voice_reply tool
    onSendVoice: VOICE_ENABLED
      ? async (oggPath) => {
          const sentVoice = await ctx.replyWithVoice(new InputFile(oggPath));
          trackMessageId(key, sentVoice.message_id);
        }
      : undefined,
  };

  try {
    const finalText = await agentLoop(messages, callbacks);

    // Final edit with complete HTML response
    if (finalText || finalTextAccum) {
      const displayText = finalText || finalTextAccum;
      finalTextAccum = displayText;
      const htmlText = mdToTelegramHtml(finalTextAccum);
      const chunks = chunkMessage(htmlText);
      await safeEdit(ctx, ctx.chat.id, sent.message_id, chunks[0]);
      for (let i = 1; i < chunks.length; i++) {
        const extra = await safeSend(ctx, chunks[i]);
        trackMessageId(key, extra.message_id);
      }

      // Only persist final text if it's not empty and not already persisted by tool loop
      if (displayText && displayText !== "(max tool iterations reached)") {
        appendMessage(key, {
          role: "assistant",
          content: displayText,
          msgId: sent.message_id,
        });
      }

      // Attach post-response inline keyboard
      const responseId = `${ctx.chat.id}_${sent.message_id}`;
      const keyboard = buildPostResponseKeyboard(toolNamesUsed, responseId);
      if (keyboard) {
        try { await ctx.api.editMessageReplyMarkup(ctx.chat.id, sent.message_id, { reply_markup: keyboard }); } catch {}
      }

      // Fire-and-forget: extract notable facts from user message
      autoRemember(ctx.message.text).catch(() => {});

      // Auto-delete tool status messages / progress card after a brief delay
      if (toolMsgIds.length > 0) {
        setTimeout(async () => {
          for (const id of toolMsgIds) {
            try { await ctx.api.deleteMessage(ctx.chat.id, id); } catch {}
          }
        }, 3000);
      }

      // Success reaction
      if (REACTIONS_ENABLED) try { await ctx.api.setMessageReaction(ctx.chat.id, ctx.message.message_id, [{ type: "emoji", emoji: "👍" }]); } catch {}
    } else {
      await safeEdit(ctx, ctx.chat.id, sent.message_id, "(empty response)");
    }
  } catch (err) {
    console.error("LLM error:", err.message);

    // Error reaction
    if (REACTIONS_ENABLED) try { await ctx.api.setMessageReaction(ctx.chat.id, ctx.message.message_id, [{ type: "emoji", emoji: "😢" }]); } catch {}

    let errorText;
    if (err.message?.includes("ECONNREFUSED")) {
      errorText = "LLM server is not reachable. Is llama.cpp running?";
    } else if (
      err.message?.includes("abort") ||
      err.message?.includes("timeout")
    ) {
      errorText = "Response timed out.";
    } else {
      errorText = `Error: ${escapeHtml(err.message)}`;
    }

    try {
      await safeEdit(ctx, ctx.chat.id, sent.message_id, errorText);
    } catch {}

    // Roll back the failed user message from history
    if (
      session.messages.length > 0 &&
      session.messages[session.messages.length - 1]._getType?.() === "human"
    ) {
      session.messages.pop();
    }
  } finally {
    clearInterval(typingInterval);
  }
});

bot.catch((err) => {
  console.error("Bot error:", err.message);
});

// --- Startup ---
loadSkills();
bot.start({
  onStart: (botInfo) => {
    console.log(`Kronos v${version} bot started as @${botInfo.username}`);
    initCron(bot.api);
    initHeartbeat(bot.api);

    // Register command menu
    bot.api.setMyCommands([
      { command: "start", description: "Show welcome message and commands" },
      { command: "clear", description: "Reset conversation context" },
      { command: "wipe", description: "Clear context and delete messages" },
      { command: "remember", description: "Save a fact to long-term memory" },
      { command: "forget", description: "Remove matching memory entries" },
      { command: "memory", description: "Display current memory" },
      { command: "skills", description: "List available skills" },
      { command: "status", description: "Show system status" },
      { command: "userid", description: "Show your Telegram user ID" },
    ]).catch(err => console.error("Failed to set commands:", err.message));
  },
});
console.log(`Kronos v${version} bot is starting...`);
