# Contributing to Kronos

Thanks for your interest in contributing! This guide covers how to report issues, suggest features, and submit code changes.

## Reporting Bugs

Open a GitHub issue with:
- Steps to reproduce
- Expected vs actual behavior
- Node.js version and OS
- Relevant logs (redact any tokens or user IDs)

## Suggesting Features

Open a GitHub issue with the `enhancement` label. Describe:
- The problem you're solving
- Your proposed solution
- Any alternatives you considered

## Code Structure

| File | Purpose |
|------|---------|
| `bot.js` | Telegram bot entry point, command handlers, message routing |
| `llm.js` | LLM client, agent loop with tool dispatch |
| `tools.js` | Central tool registry (`registerTool`, `getHandler`, `getAllSchemas`) |
| `session.js` | Session persistence (JSONL files) |
| `format.js` | HTML formatting for Telegram messages |
| `context.js` | Token estimation, context compression |
| `terminal.js` | Shell command execution tools |
| `files.js` | File management tools with sandboxing |
| `web.js` | Web search and fetch tools |
| `cron.js` | Scheduled task tools |
| `browser.js` | Playwright browser automation tools |
| `delegate.js` | Sub-agent delegation tool |
| `voice.js` | Voice message STT/TTS tools |
| `memory.js` | Long-term memory with hybrid search |
| `skills.js` | Skill loading and matching |
| `auth.js` | User authorization |
| `heartbeat.js` | Proactive check-in system |

## Adding a New Tool

Kronos uses a central tool registry. To add a new tool:

### 1. Create or modify a tool module

```js
// my-tool.js
const { registerTool } = require("./tools");

registerTool(
  {
    type: "function",
    function: {
      name: "my_tool",
      description: "Does something useful",
      parameters: {
        type: "object",
        properties: {
          input: { type: "string", description: "The input to process" },
        },
        required: ["input"],
      },
    },
  },
  async (args, callbacks) => {
    // Tool implementation
    const result = doSomething(args.input);
    return JSON.stringify({ success: true, result });
  }
);
```

### 2. Register it in `llm.js`

Add a `require("./my-tool")` line at the top of `llm.js` alongside the other tool module imports.

### 3. Add tool_search keyword

If `TOOL_SEARCH_THRESHOLD` is active, add a keyword entry in `bot.js`'s `buildSystemPrompt()` so the LLM can discover your tool.

### Key patterns

- Tool handlers receive `(args, callbacks)` — `args` are the tool parameters, `callbacks` has context like `chatId`
- Return a JSON string from handlers
- Use `callbacks.chatId` for tools that need to know which chat they're operating in
- For opt-in tools (like browser/voice), gate with an env var and conditionally require

## LangChain Message Types

Kronos uses LangChain message types throughout:

```js
const { HumanMessage, AIMessage, ToolMessage, SystemMessage } = require("@langchain/core/messages");

// AI response with tool calls
new AIMessage({ content: "", tool_calls: [{ id, name, args }] })

// Tool result
new ToolMessage({ content: resultString, tool_call_id: id })
```

When the LLM returns multiple tool calls in one response, push **one** `AIMessage` then **N** `ToolMessage`s (not N AIMessages).

## Telegram Formatting

All user-facing text should go through the formatting utilities:

```js
const { safeSend, safeEdit, escapeHtml, mdToTelegramHtml } = require("./format");

// For user-provided content
escapeHtml(userText)

// For LLM output (converts markdown to Telegram HTML)
mdToTelegramHtml(llmOutput)

// For sending messages (handles chunking and HTML parse mode)
safeSend(ctx, htmlContent)
```

## Pull Request Guidelines

1. Fork the repo and create a branch from `main`
2. Keep changes focused — one feature or fix per PR
3. Test your changes locally with `node bot.js`
4. Update `.env.example` if you add new environment variables
5. Update `CLAUDE.md` if you change architecture or add tools
6. Write clear commit messages

## Development Setup

```bash
git clone https://github.com/JayTheProdigy16/kronos.git
cd kronos
npm install
cp .env.example .env
# Edit .env with your test bot token and LLM URL
node bot.js
```

## License

By contributing, you agree that your contributions will be licensed under the Apache License 2.0.
