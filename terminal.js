/**
 * terminal.js — Command execution, background processes, safety classification, and tool schemas
 */

const { spawn } = require("child_process");

const COMMAND_TIMEOUT_MS = parseInt(process.env.COMMAND_TIMEOUT_MS || "30000", 10);
const MAX_COMMAND_TIMEOUT = parseInt(process.env.MAX_COMMAND_TIMEOUT || "300", 10);
const MAX_OUTPUT_CHARS = parseInt(process.env.MAX_OUTPUT_CHARS || "8000", 10);
const BG_PROCESS_MAX = parseInt(process.env.BG_PROCESS_MAX || "10", 10);
const AUTO_BG_YIELD_MS = parseInt(process.env.AUTO_BG_YIELD_MS || "0", 10);

// --- Tool Schemas ---

const TOOL_SCHEMAS = [
  {
    type: "function",
    function: {
      name: "execute_command",
      description:
        "Execute a bash command on the host machine. By default waits for completion (foreground). Set background=true for long-running processes.",
      parameters: {
        type: "object",
        properties: {
          command: {
            type: "string",
            description: "The bash command to execute",
          },
          timeout: {
            type: "number",
            description: "Timeout in seconds (default 30, max 300). Ignored if background=true.",
          },
          background: {
            type: "boolean",
            description: "If true, start in background and return a process ID immediately. Use check_process to poll output.",
          },
          yield_timeout: {
            type: "number",
            description: "Auto-background threshold in seconds. If the foreground command exceeds this duration, it is automatically promoted to a background process. Use check_process to poll output afterward.",
          },
        },
        required: ["command"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "check_process",
      description: "Check status and get output from a background process. Returns only new output since last poll by default. Use the wait parameter to delay before checking — saves a tool call vs running sleep separately.",
      parameters: {
        type: "object",
        properties: {
          process_id: {
            type: "string",
            description: "The process ID returned by execute_command with background=true",
          },
          full: {
            type: "boolean",
            description: "If true, return all accumulated output instead of only new output since last poll.",
          },
          wait: {
            type: "number",
            description: "Seconds to wait before checking the process. Use this instead of running a separate sleep command. Max 60.",
          },
        },
        required: ["process_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "kill_process",
      description: "Kill a running background process.",
      parameters: {
        type: "object",
        properties: {
          process_id: {
            type: "string",
            description: "The process ID to kill",
          },
        },
        required: ["process_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "send_input",
      description: "Send input (stdin) to a running background process. A trailing newline is auto-appended if missing.",
      parameters: {
        type: "object",
        properties: {
          process_id: {
            type: "string",
            description: "The background process ID to send input to",
          },
          input: {
            type: "string",
            description: "The text to send to the process stdin. A trailing newline is auto-appended if missing.",
          },
        },
        required: ["process_id", "input"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_processes",
      description: "List all tracked background processes with their status and elapsed time.",
      parameters: {
        type: "object",
        properties: {},
      },
    },
  },
];

// --- Dangerous Command Patterns ---

const DANGEROUS_PATTERNS = [
  /\bsudo\b/,
  /\brm\s+(-[rRf]+\s+)*[\/~]/,
  /\breboot\b/,
  /\bshutdown\b/,
  /\bpoweroff\b/,
  /\bsystemctl\s+(stop|disable|mask|restart)\b/,
  /\bdd\b\s+/,
  /\bmkfs\b/,
  /\bchmod\s+[0-7]*7[0-7]*\b/,
  /(?<!\d)>\s*\/dev\/(?!null)/,
  /\bkill\s+-9\b/,
  /\bpkill\b/,
  /\bkillall\b/,
  /\biptables\b|\bnft\b/,
  /\bcurl\b.*\|\s*(ba)?sh\b/,
  /\bwget\b.*\|\s*(ba)?sh\b/,
  /\bgit\s+push\s+.*--force\b/,
  /\bgit\s+reset\s+--hard\b/,
  /\bdrop\s+(database|table)\b/i,
  /:()\{\s*:\|:&\s*\};:/,
  /\beval\b.*\$/,
];

/**
 * Classify a command as "safe" or "dangerous".
 */
function classifyCommand(cmd) {
  for (const pattern of DANGEROUS_PATTERNS) {
    if (pattern.test(cmd)) return "dangerous";
  }
  return "safe";
}

// --- Foreground Command Execution (spawn-based) ---

/**
 * Execute a shell command with timeout using spawn.
 * Supports auto-background: if yieldMs > 0 and command exceeds that duration,
 * the process is promoted to the background registry.
 * @returns {Promise<{ stdout: string, stderr: string, code: number, timedOut: boolean } | { autoBackgrounded: true, processId: string }>}
 */
function executeCommand(cmd, timeoutMs = COMMAND_TIMEOUT_MS, yieldMs = AUTO_BG_YIELD_MS) {
  return new Promise((resolve) => {
    let stdout = "", stderr = "";
    let timedOut = false;
    let yielded = false;

    // Use pipe for stdin when yieldMs > 0 so stdin is available if backgrounded
    const stdinMode = yieldMs > 0 ? "pipe" : "ignore";
    const proc = spawn("sh", ["-c", cmd], { stdio: [stdinMode, "pipe", "pipe"] });

    proc.stdout.on("data", (chunk) => { if (!yielded) stdout += chunk; });
    proc.stderr.on("data", (chunk) => { if (!yielded) stderr += chunk; });

    // Hard timeout — kills process
    const hardTimer = setTimeout(() => {
      if (yielded) return;
      timedOut = true;
      proc.kill("SIGTERM");
      setTimeout(() => { try { proc.kill("SIGKILL"); } catch {} }, 3000);
    }, timeoutMs);

    // Yield timer — promotes to background registry
    let yieldTimer = null;
    if (yieldMs > 0) {
      yieldTimer = setTimeout(() => {
        if (yielded) return;

        // Check if registry has room
        const running = [...processRegistry.values()].filter((e) => e.status === "running").length;
        if (running >= BG_PROCESS_MAX) return; // fall back to foreground (hard timeout handles it)

        yielded = true;
        clearTimeout(hardTimer);

        const id = String(nextProcessId++);
        const startTime = Date.now() - yieldMs; // backdate to reflect actual start
        const entry = {
          proc,
          cmd,
          stdin: proc.stdin,
          stdout,
          stderr,
          code: null,
          status: "running",
          startTime,
          lastPollOffset: 0,
          lastPollStderrOffset: 0,
        };

        // Redirect future output to entry
        proc.stdout.removeAllListeners("data");
        proc.stderr.removeAllListeners("data");
        proc.stdout.on("data", (chunk) => { entry.stdout += chunk; });
        proc.stderr.on("data", (chunk) => { entry.stderr += chunk; });

        proc.on("close", (code) => {
          entry.code = code;
          entry.status = entry.status === "killed" ? "killed" : "done";
          try { if (entry.stdin && !entry.stdin.destroyed) entry.stdin.destroy(); } catch {}
        });

        processRegistry.set(id, entry);
        resolve({ autoBackgrounded: true, processId: id });
      }, yieldMs);
    }

    proc.on("close", (code) => {
      if (yielded) return; // already resolved via yield
      clearTimeout(hardTimer);
      if (yieldTimer) clearTimeout(yieldTimer);
      resolve({ stdout, stderr, code: code ?? 1, timedOut });
    });
  });
}

// --- Background Process Registry ---

// Map<processId, { proc, cmd, stdin, stdout, stderr, code, status, startTime, lastPollOffset, lastPollStderrOffset }>
const processRegistry = new Map();
let nextProcessId = 1;

function startBackgroundProcess(cmd) {
  // Enforce max background processes
  const running = [...processRegistry.values()].filter((e) => e.status === "running").length;
  if (running >= BG_PROCESS_MAX) {
    return null; // caller should report limit reached
  }

  const id = String(nextProcessId++);
  const proc = spawn("sh", ["-c", cmd], { stdio: ["pipe", "pipe", "pipe"] });
  const entry = {
    proc,
    cmd,
    stdin: proc.stdin,
    stdout: "",
    stderr: "",
    code: null,
    status: "running", // "running" | "done" | "killed"
    startTime: Date.now(),
    lastPollOffset: 0,
    lastPollStderrOffset: 0,
  };

  proc.stdout.on("data", (chunk) => { entry.stdout += chunk; });
  proc.stderr.on("data", (chunk) => { entry.stderr += chunk; });
  proc.on("close", (code) => {
    entry.code = code;
    entry.status = entry.status === "killed" ? "killed" : "done";
    try { if (entry.stdin && !entry.stdin.destroyed) entry.stdin.destroy(); } catch {}
  });

  processRegistry.set(id, entry);
  return id;
}

/**
 * Send input to a running background process via stdin.
 * @returns {boolean} true if input was sent, false otherwise
 */
function sendInput(id, data) {
  const entry = processRegistry.get(id);
  if (!entry || entry.status !== "running" || !entry.stdin || entry.stdin.destroyed) return false;
  try {
    entry.stdin.write(data.endsWith("\n") ? data : data + "\n");
    return true;
  } catch { return false; }
}

/**
 * Check status and get output from a background process.
 * By default returns only new output since last poll. Pass full=true for all output.
 */
function checkProcess(id, full = false) {
  const entry = processRegistry.get(id);
  if (!entry) return null;
  const elapsed = ((Date.now() - entry.startTime) / 1000).toFixed(1);

  let stdout, stderr;
  if (full) {
    stdout = entry.stdout;
    stderr = entry.stderr;
  } else {
    stdout = entry.stdout.slice(entry.lastPollOffset);
    stderr = entry.stderr.slice(entry.lastPollStderrOffset);
    entry.lastPollOffset = entry.stdout.length;
    entry.lastPollStderrOffset = entry.stderr.length;
  }

  return { id, cmd: entry.cmd, status: entry.status, stdout, stderr, code: entry.code, elapsed: elapsed + "s" };
}

/**
 * List all tracked background processes.
 */
function listProcesses() {
  const result = [];
  for (const [id, entry] of processRegistry) {
    result.push({
      id,
      cmd: entry.cmd.length > 100 ? entry.cmd.slice(0, 100) + "..." : entry.cmd,
      status: entry.status,
      elapsed: ((Date.now() - entry.startTime) / 1000).toFixed(1) + "s",
    });
  }
  return result;
}

function killProcess(id) {
  const entry = processRegistry.get(id);
  if (!entry || entry.status !== "running") return false;
  entry.status = "killed";
  entry.proc.kill("SIGTERM");
  setTimeout(() => { try { entry.proc.kill("SIGKILL"); } catch {} }, 3000);
  return true;
}

function cleanupProcess(id) {
  processRegistry.delete(id);
}

// --- Smart Output Formatting ---

/**
 * Format command output for inclusion in LLM context.
 * Uses head+tail line preservation for large outputs.
 */
function formatOutput(result, maxChars = MAX_OUTPUT_CHARS) {
  // Handle checkProcess result (has .elapsed, .status fields)
  if (result.elapsed !== undefined) {
    let output = `[process ${result.id}] status: ${result.status}, elapsed: ${result.elapsed}`;
    if (result.code !== null) output += `, exit code: ${result.code}`;
    output += "\n";
    if (result.stdout) output += result.stdout;
    if (result.stderr) {
      if (result.stdout) output += "\n";
      output += "[stderr]\n" + result.stderr;
    }
    if (!result.stdout && !result.stderr) output += "(no output yet)";
    return truncateOutput(output, maxChars);
  }

  // Handle executeCommand result
  let output = "";
  if (result.timedOut) output += "[Command timed out]\n";
  if (result.stdout) output += result.stdout;
  if (result.stderr) {
    if (output) output += "\n";
    output += "[stderr]\n" + result.stderr;
  }
  if (!result.stdout && !result.stderr && !result.timedOut) output = "(no output)";
  if (result.code !== 0) output += `\n[exit code: ${result.code}]`;

  return truncateOutput(output, maxChars);
}

/**
 * Smart truncation: keep first + last lines, elide middle.
 */
function truncateOutput(output, maxChars) {
  if (output.length <= maxChars) return output;

  const lines = output.split("\n");
  const half = Math.floor(maxChars / 2);
  let head = "", tail = "";
  let i = 0;
  while (i < lines.length && head.length + lines[i].length < half) {
    head += lines[i] + "\n";
    i++;
  }
  let j = lines.length - 1;
  while (j > i && tail.length + lines[j].length < half) {
    tail = lines[j] + "\n" + tail;
    j--;
  }
  const omitted = j - i + 1;
  output = head + `\n[...${omitted} lines omitted...]\n` + tail;

  return output;
}

module.exports = {
  TOOL_SCHEMAS,
  classifyCommand,
  executeCommand,
  startBackgroundProcess,
  sendInput,
  checkProcess,
  killProcess,
  cleanupProcess,
  listProcesses,
  formatOutput,
  MAX_COMMAND_TIMEOUT,
};

// --- Register tools in central registry ---
const { registerTool } = require("./tools");

registerTool(TOOL_SCHEMAS[0], async (args, callbacks) => {
  const cmd = args.command || "";
  const background = args.background || false;
  const timeoutSec = args.timeout;
  const timeoutMs = timeoutSec
    ? Math.min(timeoutSec, MAX_COMMAND_TIMEOUT) * 1000
    : parseInt(process.env.COMMAND_TIMEOUT_MS || "30000", 10);
  const yieldSec = args.yield_timeout;
  const yieldMs = yieldSec
    ? Math.min(yieldSec, MAX_COMMAND_TIMEOUT) * 1000
    : parseInt(process.env.AUTO_BG_YIELD_MS || "0", 10);

  if (background) {
    const processId = startBackgroundProcess(cmd);
    return processId
      ? `Background process started. Process ID: ${processId}`
      : "Failed: maximum background process limit reached.";
  }

  const safety = classifyCommand(cmd);
  if (safety === "dangerous") {
    const approved = await callbacks.onConfirmNeeded(cmd);
    if (!approved) return "Command denied by user.";
  }

  const result = await executeCommand(cmd, timeoutMs, yieldMs);
  if (result.autoBackgrounded) {
    return `Command auto-backgrounded (exceeded ${yieldSec || (yieldMs / 1000)}s). Process ID: ${result.processId}. Use check_process to poll output.`;
  }
  return formatOutput(result);
});

registerTool(TOOL_SCHEMAS[1], async (args) => {
  const waitSec = Math.min(args.wait || 0, 60);
  if (waitSec > 0) await new Promise((r) => setTimeout(r, waitSec * 1000));
  const full = args.full || false;
  const info = checkProcess(args.process_id, full);
  return info ? formatOutput(info) : "Process not found.";
});

registerTool(TOOL_SCHEMAS[2], async (args) => {
  const ok = killProcess(args.process_id);
  return ok ? "Process killed." : "Process not found or already stopped.";
});

registerTool(TOOL_SCHEMAS[3], async (args) => {
  const ok = sendInput(args.process_id, args.input || "");
  return ok ? "Input sent successfully." : "Failed: process not found, not running, or stdin unavailable.";
});

registerTool(TOOL_SCHEMAS[4], async () => {
  const procs = listProcesses();
  return procs.length === 0
    ? "No tracked processes."
    : procs.map((p) => `[${p.id}] ${p.status} (${p.elapsed}) ${p.cmd}`).join("\n");
});
