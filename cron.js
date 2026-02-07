/**
 * cron.js -- Scheduled tasks with persistence
 * Tools: schedule_task, list_schedules, delete_schedule
 */

const fs = require("fs");
const path = require("path");
const { registerTool } = require("./tools");
const { escapeHtml } = require("./format");

// --- Config ---
const DATA_DIR = path.join(__dirname, "data");
const JOBS_FILE = path.join(DATA_DIR, "cron-jobs.json");
const MAX_CRON_JOBS = parseInt(process.env.MAX_CRON_JOBS || "50", 10);

// --- State ---
// Map<jobId, { job: object, cronInstance: Cron }>
const activeJobs = new Map();
let nextJobId = 1;
let botApi = null;
let Cron = null;

// --- Persistence ---

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function loadJobs() {
  if (!fs.existsSync(JOBS_FILE)) return [];
  try {
    return JSON.parse(fs.readFileSync(JOBS_FILE, "utf-8"));
  } catch {
    return [];
  }
}

function saveJobs() {
  ensureDataDir();
  const jobs = [];
  for (const [, entry] of activeJobs) {
    jobs.push(entry.job);
  }
  const tmpFile = JOBS_FILE + ".tmp";
  fs.writeFileSync(tmpFile, JSON.stringify(jobs, null, 2));
  fs.renameSync(tmpFile, JOBS_FILE);
}

// --- Job Execution ---

function getCron() {
  if (!Cron) {
    try {
      Cron = require("croner");
    } catch {
      return null;
    }
  }
  return Cron;
}

async function executeJob(job) {
  if (!botApi) return;

  try {
    if (job.actionType === "message") {
      try {
        await botApi.sendMessage(job.chatId, escapeHtml(job.action), { parse_mode: "HTML" });
      } catch {
        await botApi.sendMessage(job.chatId, job.action);
      }
    } else if (job.actionType === "command") {
      const { classifyCommand, executeCommand, formatOutput } = require("./terminal");
      const safety = classifyCommand(job.action);
      if (safety === "dangerous") {
        try {
          await botApi.sendMessage(job.chatId,
            `[Cron: <b>${escapeHtml(job.name)}</b>] Skipped dangerous command: <code>${escapeHtml(job.action)}</code>`,
            { parse_mode: "HTML" }
          );
        } catch {
          await botApi.sendMessage(job.chatId, `[Cron: ${job.name}] Skipped dangerous command: ${job.action}`);
        }
        return;
      }
      const result = await executeCommand(job.action, 30000, 0);
      const output = formatOutput(result);
      const display = output.length > 3000 ? output.slice(0, 3000) + "\n[...truncated]" : output;
      try {
        await botApi.sendMessage(job.chatId,
          `[Cron: <b>${escapeHtml(job.name)}</b>]\n<pre>${escapeHtml(display)}</pre>`,
          { parse_mode: "HTML" }
        );
      } catch {
        await botApi.sendMessage(job.chatId, `[Cron: ${job.name}]\n${display}`);
      }
    }
  } catch (err) {
    console.error(`[cron] Job ${job.id} failed:`, err.message);
  }

  // One-shot jobs: auto-delete
  if (job.deleteAfterRun) {
    deleteJob(job.id);
  }
}

function scheduleJob(job) {
  const CronClass = getCron();
  if (!CronClass) return false;

  let cronPattern;
  if (job.scheduleType === "cron") {
    cronPattern = job.schedule;
  } else if (job.scheduleType === "every") {
    // Parse interval strings like "5m", "1h", "30s"
    cronPattern = parseInterval(job.schedule);
    if (!cronPattern) return false;
  } else if (job.scheduleType === "at") {
    // One-shot: use croner's maxRuns option
    cronPattern = parseAtTime(job.schedule);
    if (!cronPattern) return false;
  } else {
    return false;
  }

  try {
    const options = {
      timezone: job.timezone || "UTC",
    };
    if (job.scheduleType === "at") {
      options.maxRuns = 1;
    }

    const cronInstance = new CronClass(cronPattern, options, () => executeJob(job));
    activeJobs.set(job.id, { job, cronInstance });
    return true;
  } catch (err) {
    console.error(`[cron] Failed to schedule job ${job.id}:`, err.message);
    return false;
  }
}

function parseInterval(intervalStr) {
  // "5m" -> "*/5 * * * *", "1h" -> "0 */1 * * *", "30s" -> "*/1 * * * *" (minimum 1 min)
  const match = intervalStr.match(/^(\d+)\s*(s|sec|m|min|h|hr|d|day)s?$/i);
  if (!match) return intervalStr; // assume raw cron if can't parse

  const val = parseInt(match[1], 10);
  const unit = match[2].toLowerCase();

  if (unit === "s" || unit === "sec") return `*/1 * * * *`; // min 1 minute
  if (unit === "m" || unit === "min") return `*/${val} * * * *`;
  if (unit === "h" || unit === "hr") return `0 */${val} * * *`;
  if (unit === "d" || unit === "day") return `0 0 */${val} * *`;
  return intervalStr;
}

function parseAtTime(atStr) {
  // Try to parse as ISO date or relative time
  // "2025-12-25T10:00:00" -> use Date to compute cron
  // "in 5 minutes" -> compute from now
  const relMatch = atStr.match(/^in\s+(\d+)\s*(s|sec|m|min|h|hr|d|day)s?$/i);
  if (relMatch) {
    const val = parseInt(relMatch[1], 10);
    const unit = relMatch[2].toLowerCase();
    const now = new Date();
    if (unit === "s" || unit === "sec") now.setSeconds(now.getSeconds() + val);
    else if (unit === "m" || unit === "min") now.setMinutes(now.getMinutes() + val);
    else if (unit === "h" || unit === "hr") now.setHours(now.getHours() + val);
    else if (unit === "d" || unit === "day") now.setDate(now.getDate() + val);
    return dateToCron(now);
  }

  // Try ISO date
  const date = new Date(atStr);
  if (!isNaN(date.getTime())) {
    return dateToCron(date);
  }

  return null;
}

function dateToCron(date) {
  return `${date.getMinutes()} ${date.getHours()} ${date.getDate()} ${date.getMonth() + 1} *`;
}

function deleteJob(id) {
  const entry = activeJobs.get(id);
  if (!entry) return false;
  try { entry.cronInstance.stop(); } catch {}
  activeJobs.delete(id);
  saveJobs();
  return true;
}

// --- Init ---

function initCron(api) {
  botApi = api;
  const CronClass = getCron();
  if (!CronClass) {
    console.log("[cron] croner not installed. Scheduling disabled. Run: npm install croner");
    return;
  }

  const savedJobs = loadJobs();
  for (const job of savedJobs) {
    if (job.id >= nextJobId) nextJobId = job.id + 1;
    if (job.enabled !== false) {
      scheduleJob(job);
    }
  }
  console.log(`[cron] Restored ${savedJobs.length} scheduled jobs`);
}

// --- Tool Schemas ---

const SCHEDULE_TASK_SCHEMA = {
  type: "function",
  function: {
    name: "schedule_task",
    description: 'Schedule a recurring or one-time task. schedule_type: "cron" (cron expression), "every" (interval like "5m", "1h"), "at" (one-shot, e.g. "in 5 minutes" or ISO date). action_type: "command" (run shell command) or "message" (send text message).',
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Human-readable name for this scheduled task" },
        schedule_type: {
          type: "string",
          enum: ["cron", "every", "at"],
          description: 'Type: "cron" (cron expression), "every" (interval), "at" (one-shot)',
        },
        schedule: { type: "string", description: 'Schedule value. Examples: "*/5 * * * *" (cron), "5m" (every), "in 10 minutes" (at)' },
        timezone: { type: "string", description: "IANA timezone (default: UTC). Example: America/New_York" },
        action: { type: "string", description: "The command to run or message to send" },
        action_type: {
          type: "string",
          enum: ["command", "message"],
          description: '"command" to run a shell command, "message" to send a text message',
        },
        delete_after_run: { type: "boolean", description: "If true, delete this job after it runs once (for one-shot tasks)" },
      },
      required: ["name", "schedule_type", "schedule", "action", "action_type"],
    },
  },
};

const LIST_SCHEDULES_SCHEMA = {
  type: "function",
  function: {
    name: "list_schedules",
    description: "List all scheduled tasks with their IDs, schedules, and status.",
    parameters: {
      type: "object",
      properties: {},
    },
  },
};

const DELETE_SCHEDULE_SCHEMA = {
  type: "function",
  function: {
    name: "delete_schedule",
    description: "Delete a scheduled task by its ID.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "The schedule ID to delete" },
      },
      required: ["id"],
    },
  },
};

// --- Register Tools ---

registerTool(SCHEDULE_TASK_SCHEMA, async (args, callbacks) => {
  const CronClass = getCron();
  if (!CronClass) return "Error: croner not installed. Run: npm install croner";

  if (activeJobs.size >= MAX_CRON_JOBS) {
    return `Error: maximum scheduled jobs reached (${MAX_CRON_JOBS}). Delete some first.`;
  }

  const chatId = callbacks.chatId;
  if (!chatId) return "Error: could not determine chat ID for scheduling.";

  const job = {
    id: nextJobId++,
    name: args.name,
    scheduleType: args.schedule_type,
    schedule: args.schedule,
    action: args.action,
    actionType: args.action_type,
    chatId: String(chatId),
    timezone: args.timezone || "UTC",
    enabled: true,
    deleteAfterRun: args.delete_after_run || false,
    createdAt: new Date().toISOString(),
  };

  const ok = scheduleJob(job);
  if (!ok) return `Error: failed to parse schedule "${args.schedule}" for type "${args.schedule_type}".`;

  saveJobs();
  return `Scheduled task "${job.name}" (ID: ${job.id}). Type: ${job.scheduleType}, Schedule: ${job.schedule}, Action: ${job.actionType}`;
});

registerTool(LIST_SCHEDULES_SCHEMA, async () => {
  if (activeJobs.size === 0) return "No scheduled tasks.";

  const lines = [];
  for (const [id, entry] of activeJobs) {
    const j = entry.job;
    lines.push(
      `[${j.id}] "${j.name}" | ${j.scheduleType}: ${j.schedule} | ${j.actionType}: ${j.action.slice(0, 60)}${j.action.length > 60 ? "..." : ""} | tz: ${j.timezone}`
    );
  }
  return lines.join("\n");
});

registerTool(DELETE_SCHEDULE_SCHEMA, async (args) => {
  const id = parseInt(args.id, 10);
  if (isNaN(id)) return "Error: invalid schedule ID.";
  const ok = deleteJob(id);
  return ok ? `Deleted schedule ${id}.` : `Schedule ${id} not found.`;
});

module.exports = { initCron, deleteJob, activeJobs, loadJobs, saveJobs };
