/**
 * delegate.js -- Task delegation to sub-agents
 * Tool: delegate_task
 * Spawns an isolated agentLoop with fresh context and silent callbacks.
 */

const { registerTool } = require("./tools");
const { SystemMessage, HumanMessage } = require("@langchain/core/messages");

const MAX_SUB_AGENTS = parseInt(process.env.MAX_SUB_AGENTS || "2", 10);
let activeSubAgents = 0;

const DELEGATE_SCHEMA = {
  type: "function",
  function: {
    name: "delegate_task",
    description: "Delegate a task to a sub-agent that runs in isolation. The sub-agent has access to all tools but cannot approve dangerous commands. Returns the sub-agent's final text response.",
    parameters: {
      type: "object",
      properties: {
        instruction: { type: "string", description: "Clear, specific instruction for the sub-agent" },
        context: { type: "string", description: "Optional context or background information for the sub-agent" },
      },
      required: ["instruction"],
    },
  },
};

registerTool(DELEGATE_SCHEMA, async (args) => {
  if (activeSubAgents >= MAX_SUB_AGENTS) {
    return `Error: maximum concurrent sub-agents reached (${MAX_SUB_AGENTS}). Wait for current tasks to complete.`;
  }

  activeSubAgents++;

  try {
    // Lazy-load agentLoop to avoid circular dependency
    const { agentLoop } = require("./llm");

    const systemText = "You are a Kronos sub-agent. Complete the task concisely. You have access to terminal, file, web, and scheduling tools. Do not ask questions — just complete the task and return the result."
      + (args.context ? `\n\nContext: ${args.context}` : "");

    const messages = [
      new SystemMessage(systemText),
      new HumanMessage(args.instruction),
    ];

    // Silent callbacks -- no Telegram messages from sub-agent
    const silentCallbacks = {
      onTextChunk: () => {},
      onToolCall: async () => ({ message_id: 0, _startTime: Date.now() }),
      onToolResult: async () => {},
      onConfirmNeeded: async () => false, // sub-agents cannot approve dangerous commands
      onAppendMessage: () => {},
    };

    const result = await agentLoop(messages, silentCallbacks);
    return result || "(sub-agent returned no response)";
  } catch (err) {
    return `Sub-agent error: ${err.message}`;
  } finally {
    activeSubAgents--;
  }
});

module.exports = { MAX_SUB_AGENTS };
