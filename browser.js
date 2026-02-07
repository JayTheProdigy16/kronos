/**
 * browser.js -- Browser automation (opt-in, requires BROWSER_ENABLED=true)
 * Tools: web_browse, web_click, web_type, web_screenshot
 * Uses Playwright with accessibility tree snapshots (not screenshots).
 */

const { registerTool } = require("./tools");

const BROWSER_ENABLED = process.env.BROWSER_ENABLED === "true";
const BROWSER_TIMEOUT = parseInt(process.env.BROWSER_TIMEOUT_MS || "30000", 10);

// --- Singleton browser state ---
let browser = null;
let page = null;
let refMap = new Map(); // ref -> { role, name, selector }

// --- Helpers ---

async function ensureBrowser() {
  if (browser && page) return page;

  let playwright;
  try {
    playwright = require("playwright-core");
  } catch {
    throw new Error("playwright-core not installed. Run: npm install playwright-core");
  }

  browser = await playwright.chromium.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });
  const context = await browser.newContext({
    userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  });
  page = await context.newPage();
  page.setDefaultTimeout(BROWSER_TIMEOUT);
  return page;
}

async function closeBrowser() {
  if (browser) {
    try { await browser.close(); } catch {}
    browser = null;
    page = null;
    refMap.clear();
  }
}

/**
 * Build accessibility tree snapshot from current page.
 * Returns compact ref format: @e1: button "Submit", @e2: link "Home", etc.
 */
async function buildSnapshot() {
  const p = await ensureBrowser();
  refMap.clear();

  const snapshot = await p.accessibility.snapshot({ interestingOnly: true });
  if (!snapshot) return "(empty page - no accessible elements)";

  const lines = [];
  let refId = 1;

  function walk(node, depth = 0) {
    if (!node) return;
    const indent = "  ".repeat(depth);
    const ref = `@e${refId++}`;
    const name = node.name ? `"${node.name.slice(0, 80)}"` : "";
    const value = node.value ? ` [${node.value.slice(0, 40)}]` : "";
    const role = node.role || "generic";

    // Skip generic containers without names
    if (role !== "generic" || name) {
      lines.push(`${indent}${ref}: ${role} ${name}${value}`);
      refMap.set(ref, { role, name: node.name || "", index: refId - 1 });
    }

    if (node.children) {
      for (const child of node.children) {
        walk(child, depth + (role !== "generic" || name ? 1 : 0));
      }
    }
  }

  walk(snapshot);

  const url = p.url();
  const title = await p.title();
  const header = `Page: ${title}\nURL: ${url}\n---\n`;

  // Truncate if too large
  const body = lines.join("\n");
  if (body.length > 10000) {
    return header + body.slice(0, 10000) + "\n[...truncated]";
  }
  return header + body;
}

async function resolveRef(ref) {
  const entry = refMap.get(ref);
  if (!entry) throw new Error(`Element ref ${ref} not found. Take a new snapshot first.`);

  const p = await ensureBrowser();
  const { role, name } = entry;

  // Use role-based selectors
  const locator = p.getByRole(role, { name, exact: false });
  const count = await locator.count();
  if (count === 0) throw new Error(`Element ${ref} (${role} "${name}") no longer exists on page.`);
  return locator.first();
}

// --- Tool Schemas ---

const BROWSE_SCHEMA = {
  type: "function",
  function: {
    name: "web_browse",
    description: "Navigate to a URL and return the page's accessibility tree snapshot. Use this to see page structure and interactive elements.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "The URL to navigate to" },
      },
      required: ["url"],
    },
  },
};

const CLICK_SCHEMA = {
  type: "function",
  function: {
    name: "web_click",
    description: 'Click an element on the current page by its ref (e.g. "@e5"). Returns updated accessibility snapshot.',
    parameters: {
      type: "object",
      properties: {
        ref: { type: "string", description: 'Element reference from snapshot (e.g. "@e5")' },
      },
      required: ["ref"],
    },
  },
};

const TYPE_SCHEMA = {
  type: "function",
  function: {
    name: "web_type",
    description: 'Type text into a form field by its ref. Set submit=true to press Enter after typing.',
    parameters: {
      type: "object",
      properties: {
        ref: { type: "string", description: 'Element reference from snapshot (e.g. "@e3")' },
        text: { type: "string", description: "Text to type" },
        submit: { type: "boolean", description: "Press Enter after typing (default false)" },
      },
      required: ["ref", "text"],
    },
  },
};

const SCREENSHOT_SCHEMA = {
  type: "function",
  function: {
    name: "web_screenshot",
    description: "Take a screenshot of the current page. Returns the file path of the saved screenshot.",
    parameters: {
      type: "object",
      properties: {},
    },
  },
};

// --- Only register tools if browser is enabled ---

if (BROWSER_ENABLED) {
  registerTool(BROWSE_SCHEMA, async (args) => {
    try {
      const { validateUrl } = require("./web");
      const url = validateUrl(args.url);
      const p = await ensureBrowser();
      await p.goto(url, { waitUntil: "domcontentloaded", timeout: BROWSER_TIMEOUT });
      await p.waitForTimeout(1000); // let dynamic content settle
      return await buildSnapshot();
    } catch (err) {
      return `Browse error: ${err.message}`;
    }
  });

  registerTool(CLICK_SCHEMA, async (args) => {
    try {
      const element = await resolveRef(args.ref);
      await element.click();
      await page.waitForTimeout(1000);
      return await buildSnapshot();
    } catch (err) {
      return `Click error: ${err.message}`;
    }
  });

  registerTool(TYPE_SCHEMA, async (args) => {
    try {
      const element = await resolveRef(args.ref);
      await element.fill(args.text);
      if (args.submit) {
        await element.press("Enter");
        await page.waitForTimeout(1000);
      }
      return await buildSnapshot();
    } catch (err) {
      return `Type error: ${err.message}`;
    }
  });

  registerTool(SCREENSHOT_SCHEMA, async (args, callbacks) => {
    try {
      const p = await ensureBrowser();
      const fs = require("fs");
      const path = require("path");
      const dir = path.join(__dirname, "data", "screenshots");
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const filename = `screenshot-${Date.now()}.png`;
      const filepath = path.join(dir, filename);
      await p.screenshot({ path: filepath, fullPage: false });
      return `Screenshot saved to ${filepath}`;
    } catch (err) {
      return `Screenshot error: ${err.message}`;
    }
  });

  console.log("[browser] Browser tools enabled");
} else {
  console.log("[browser] Browser tools disabled (set BROWSER_ENABLED=true to enable)");
}

module.exports = { ensureBrowser, closeBrowser, buildSnapshot, BROWSER_ENABLED };
