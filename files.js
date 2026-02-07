/**
 * files.js -- File operations with path sandboxing
 * Tools: read_file, write_file, edit_file, list_files
 */

const fs = require("fs");
const path = require("path");
const { registerTool } = require("./tools");

// --- Config ---
const SANDBOX_ROOTS = (process.env.FILE_SANDBOX_ROOTS || __dirname)
  .split(",")
  .map((p) => path.resolve(p.trim().replace(/^~/, process.env.HOME || "")));

const DENY_PATTERNS = [
  /\.env$/,
  /\.ssh[/\\]/,
  /\.git[/\\]config$/,
  /\.key$/,
  /\.pem$/,
  /node_modules[/\\]/,
  /id_rsa/,
  /id_ed25519/,
  /credentials\.json$/,
];

// --- Path Validation ---

function validatePath(inputPath) {
  const resolved = path.resolve(inputPath.replace(/^~/, process.env.HOME || ""));

  // Check deny patterns
  for (const pattern of DENY_PATTERNS) {
    if (pattern.test(resolved)) {
      throw new Error(`Access denied: path matches deny pattern (${pattern})`);
    }
  }

  // Resolve symlinks for the portion that exists
  let realPath = resolved;
  try {
    realPath = fs.realpathSync(resolved);
  } catch {
    // File may not exist yet -- resolve parent
    const parent = path.dirname(resolved);
    try {
      const realParent = fs.realpathSync(parent);
      realPath = path.join(realParent, path.basename(resolved));
    } catch {
      // Parent doesn't exist either -- use resolved path
    }
  }

  // Check sandbox roots
  const inSandbox = SANDBOX_ROOTS.some(
    (root) => realPath === root || realPath.startsWith(root + path.sep)
  );
  if (!inSandbox) {
    throw new Error(`Access denied: path outside sandbox roots (${SANDBOX_ROOTS.join(", ")})`);
  }

  return realPath;
}

// --- Tool Schemas ---

const READ_FILE_SCHEMA = {
  type: "function",
  function: {
    name: "read_file",
    description: "Read the contents of a file. Returns content with line numbers. Use offset and limit for large files.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute or relative file path to read" },
        offset: { type: "integer", description: "Starting line number (1-based, default 1)" },
        limit: { type: "integer", description: "Maximum number of lines to return (default: all)" },
      },
      required: ["path"],
    },
  },
};

const WRITE_FILE_SCHEMA = {
  type: "function",
  function: {
    name: "write_file",
    description: "Write content to a file. Creates parent directories if needed. Overwrites existing content.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute or relative file path to write" },
        content: { type: "string", description: "The content to write to the file" },
      },
      required: ["path", "content"],
    },
  },
};

const EDIT_FILE_SCHEMA = {
  type: "function",
  function: {
    name: "edit_file",
    description: "Edit a file by replacing the first occurrence of old_text with new_text. Fails if old_text is not found.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute or relative file path to edit" },
        old_text: { type: "string", description: "The exact text to find and replace (first occurrence)" },
        new_text: { type: "string", description: "The replacement text" },
      },
      required: ["path", "old_text", "new_text"],
    },
  },
};

const LIST_FILES_SCHEMA = {
  type: "function",
  function: {
    name: "list_files",
    description: "List files in a directory. Supports glob-like patterns (* and **). Returns file paths relative to the given directory.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory path to list" },
        pattern: { type: "string", description: "Glob pattern to filter results (e.g. '*.js', '**/*.md'). Default: '*'" },
      },
      required: ["path"],
    },
  },
};

// --- Helpers ---

function globToRegex(pattern) {
  let regex = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")  // escape special regex chars (except * and ?)
    .replace(/\*\*/g, "\0")                  // placeholder for **
    .replace(/\*/g, "[^/\\\\]*")             // * = anything except separator
    .replace(/\?/g, "[^/\\\\]")              // ? = single char
    .replace(/\0/g, ".*");                   // ** = anything including separators
  return new RegExp("^" + regex + "$");
}

function walkDir(dir, maxDepth = 10, depth = 0) {
  if (depth > maxDepth) return [];
  const results = [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      // Skip denied directories
      const isDenied = DENY_PATTERNS.some((p) => p.test(fullPath + "/"));
      if (!isDenied) {
        results.push(fullPath + "/");
        results.push(...walkDir(fullPath, maxDepth, depth + 1));
      }
    } else {
      results.push(fullPath);
    }
  }
  return results;
}

// --- Register Tools ---

registerTool(READ_FILE_SCHEMA, async (args) => {
  const filePath = validatePath(args.path);
  if (!fs.existsSync(filePath)) return `Error: file not found: ${args.path}`;
  const stat = fs.statSync(filePath);
  if (stat.isDirectory()) return `Error: path is a directory, not a file: ${args.path}`;

  const content = fs.readFileSync(filePath, "utf-8");
  const lines = content.split("\n");
  const offset = Math.max((args.offset || 1) - 1, 0);
  const limit = args.limit || lines.length;
  const slice = lines.slice(offset, offset + limit);

  const numbered = slice.map((line, i) => `${offset + i + 1}: ${line}`).join("\n");
  const header = `File: ${args.path} (${lines.length} lines, ${stat.size} bytes)`;
  const truncNote = slice.length < lines.length ? `\n[Showing lines ${offset + 1}-${offset + slice.length} of ${lines.length}]` : "";
  return `${header}${truncNote}\n${numbered}`;
});

registerTool(WRITE_FILE_SCHEMA, async (args) => {
  const filePath = validatePath(args.path);
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(filePath, args.content, "utf-8");
  const bytes = Buffer.byteLength(args.content, "utf-8");
  return `Wrote ${bytes} bytes to ${args.path}`;
});

registerTool(EDIT_FILE_SCHEMA, async (args) => {
  const filePath = validatePath(args.path);
  if (!fs.existsSync(filePath)) return `Error: file not found: ${args.path}`;

  const content = fs.readFileSync(filePath, "utf-8");
  const idx = content.indexOf(args.old_text);
  if (idx === -1) return `Error: old_text not found in ${args.path}`;

  const newContent = content.slice(0, idx) + args.new_text + content.slice(idx + args.old_text.length);
  fs.writeFileSync(filePath, newContent, "utf-8");
  return `Edited ${args.path}: replaced ${args.old_text.length} chars at offset ${idx}`;
});

registerTool(LIST_FILES_SCHEMA, async (args) => {
  const dirPath = validatePath(args.path);
  if (!fs.existsSync(dirPath)) return `Error: directory not found: ${args.path}`;
  if (!fs.statSync(dirPath).isDirectory()) return `Error: not a directory: ${args.path}`;

  const pattern = args.pattern || "*";
  const allFiles = walkDir(dirPath);
  const regex = globToRegex(pattern);

  const matches = allFiles
    .map((f) => path.relative(dirPath, f))
    .filter((rel) => regex.test(rel))
    .slice(0, 200); // cap results

  if (matches.length === 0) return `No files matching '${pattern}' in ${args.path}`;
  const truncNote = matches.length === 200 ? "\n[Results truncated at 200 entries]" : "";
  return matches.join("\n") + truncNote;
});

module.exports = { validatePath, SANDBOX_ROOTS };
