/**
 * tools.js -- Central Tool Registry with tool search
 * All tool modules call registerTool() at load time.
 * llm.js uses getAllSchemas() and getHandler() for generic dispatch.
 *
 * Includes a built-in `tool_search` meta-tool (Anthropic ACI recommendation)
 * that lets the LLM discover tools by keyword instead of receiving all schemas at once.
 */

// Map<toolName, { schema, handler }>
const registry = new Map();

// Tool search threshold — if total tools exceed this, only send core tools + tool_search.
// The LLM must call tool_search to discover the rest.
const TOOL_SEARCH_THRESHOLD = parseInt(process.env.TOOL_SEARCH_THRESHOLD || "0", 10);

// Only tool_search is always sent — everything else is discovered dynamically.
const CORE_TOOLS = new Set(["tool_search"]);

/**
 * Register a tool with its OpenAI-compatible schema and async handler.
 * @param {object} schema - OpenAI function-calling schema
 * @param {(args: object, callbacks: object) => Promise<string>} handler - returns string result
 */
function registerTool(schema, handler) {
  const name = schema.function.name;
  if (registry.has(name)) {
    throw new Error(`Tool already registered: ${name}`);
  }
  registry.set(name, { schema, handler });
}

/**
 * Get all registered tool schemas as an array (for llm.invoke({ tools })).
 * If TOOL_SEARCH_THRESHOLD > 0 and total tools exceed it, returns only
 * core tools + tool_search. The LLM calls tool_search to get the rest.
 */
function getAllSchemas() {
  const all = [...registry.values()].map((entry) => entry.schema);
  if (TOOL_SEARCH_THRESHOLD > 0 && all.length > TOOL_SEARCH_THRESHOLD) {
    return all.filter((s) => CORE_TOOLS.has(s.function.name));
  }
  return all;
}

/**
 * Get every registered schema regardless of threshold (used by tool_search handler).
 */
function getAllSchemasUnfiltered() {
  return [...registry.values()].map((entry) => entry.schema);
}

/**
 * Get the handler function for a tool by name.
 * @returns {Function|null}
 */
function getHandler(name) {
  const entry = registry.get(name);
  return entry ? entry.handler : null;
}

/**
 * Get a single tool schema by name.
 * @returns {object|null}
 */
function getSchemaByName(name) {
  const entry = registry.get(name);
  return entry ? entry.schema : null;
}

/**
 * Search tools by keyword. Matches against name and description.
 * Returns matching tool summaries (name + description + param list).
 */
function searchTools(query) {
  const q = query.toLowerCase();
  const results = [];

  for (const [name, { schema }] of registry) {
    if (name === "tool_search") continue; // don't return self

    const desc = schema.function.description || "";
    const nameMatch = name.toLowerCase().includes(q);
    const descMatch = desc.toLowerCase().includes(q);

    // Also match individual query words
    const words = q.split(/\s+/).filter((w) => w.length > 2);
    const wordHits = words.filter(
      (w) => name.toLowerCase().includes(w) || desc.toLowerCase().includes(w)
    ).length;

    if (nameMatch || descMatch || wordHits > 0) {
      const params = schema.function.parameters?.properties || {};
      const paramNames = Object.keys(params);
      const required = schema.function.parameters?.required || [];

      results.push({
        name,
        description: desc,
        params: paramNames.map((p) => {
          const info = params[p];
          const req = required.includes(p) ? " (required)" : "";
          return `  ${p}: ${info.type || "any"}${req} — ${info.description || ""}`;
        }),
        score: (nameMatch ? 3 : 0) + (descMatch ? 2 : 0) + wordHits,
      });
    }
  }

  results.sort((a, b) => b.score - a.score);
  return results;
}

// --- Register the tool_search meta-tool ---

const TOOL_SEARCH_SCHEMA = {
  type: "function",
  function: {
    name: "tool_search",
    description:
      "Search for available tools by keyword. Use this when you're not sure which tool to use, " +
      "or when you need to find a tool for a specific task. Returns matching tool names, " +
      "descriptions, and parameter details. Examples: \"file\", \"web search\", \"schedule\", \"browser\".",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Keyword or phrase to search for (e.g. 'file', 'web', 'schedule', 'process')",
        },
      },
      required: ["query"],
    },
  },
};

registerTool(TOOL_SEARCH_SCHEMA, async (args) => {
  const query = args.query || "";
  if (!query.trim()) {
    // No query — list all tools
    const all = getAllSchemasUnfiltered();
    const lines = all
      .filter((s) => s.function.name !== "tool_search")
      .map((s) => `- ${s.function.name}: ${s.function.description?.slice(0, 100) || ""}`);
    return `All available tools (${lines.length}):\n${lines.join("\n")}`;
  }

  const results = searchTools(query);
  if (results.length === 0) return `No tools found matching "${query}".`;

  const lines = results.map((r) => {
    let entry = `## ${r.name}\n${r.description}`;
    if (r.params.length > 0) {
      entry += `\nParameters:\n${r.params.join("\n")}`;
    }
    return entry;
  });

  return `Found ${results.length} tool(s) matching "${query}":\n\n${lines.join("\n\n")}`;
});

module.exports = { registerTool, getAllSchemas, getAllSchemasUnfiltered, getHandler, getSchemaByName, searchTools };
