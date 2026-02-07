# Kronos — Local AI Telegram Assistant

## Overview

Kronos is a Telegram bot powered by a local LLM (Qwen3-Next via llama.cpp). It supports tool calling, web search, file management, scheduled tasks, browser automation, sub-agent delegation, and bidirectional voice messages. All inference runs locally — no cloud AI APIs.

## Architecture

```
Telegram (grammY) → bot.js → llm.js (agentLoop) → llama.cpp (OpenAI-compat API)
                                ↕
                    tools.js (central registry)
                    ├── terminal.js  (5 tools: execute_command, check_process, kill_process, send_input, list_processes)
                    ├── files.js     (4 tools: read_file, write_file, edit_file, list_files)
                    ├── web.js       (3 tools: web_search, web_fetch, send_image)
                    ├── cron.js      (3 tools: schedule_task, list_schedules, delete_schedule)
                    ├── browser.js   (4 tools: web_browse, web_click, web_type, web_screenshot) [opt-in]
                    ├── delegate.js  (1 tool: delegate_task)
                    └── voice.js     (1 tool: voice_reply) [opt-in]
```

**Total: 21 tools** (+ tool_search meta-tool)

## Source Files

| File | Purpose |
|------|---------|
| `bot.js` | Telegram bot entry point, command handlers, message handlers (text, photo, voice), callbacks |
| `llm.js` | LLM client (ChatOpenAI), agentLoop with tool dispatch, retry logic, self-reflection |
| `tools.js` | Central tool registry — `registerTool()`, `getAllSchemas()`, `getHandler()`, `searchTools()` |
| `session.js` | Session persistence (JSONL), message history with smart trimming, message ID tracking |
| `auth.js` | User allowlist/admin checks via `ALLOWED_USERS` and `ADMIN_USERS` env vars |
| `format.js` | HTML formatting for Telegram — `escapeHtml`, `mdToTelegramHtml`, `safeSend`, `safeEdit`, `chunkMessage` |
| `context.js` | Token estimation, context compression, conversation summarization |
| `terminal.js` | Shell command execution, background processes, stdin pipe, incremental polling |
| `files.js` | File CRUD with path sandboxing (`FILE_SANDBOX_ROOTS`, deny patterns) |
| `web.js` | Web search (local SearXNG), page fetch (Jina + Readability), image sending |
| `cron.js` | Scheduled tasks via croner, persisted to `data/cron-jobs.json` |
| `heartbeat.js` | Proactive LLM check-ins on a timer (`HEARTBEAT_CHAT_ID`, `HEARTBEAT_INTERVAL_MIN`) |
| `skills.js` | Skill loading from `skills/*.md` (YAML frontmatter), keyword trigger matching |
| `memory.js` | Long-term memory with hybrid search (vector + BM25), stored in `memory/MEMORY.md` |
| `browser.js` | Playwright browser automation (opt-in via `BROWSER_ENABLED=true`) |
| `delegate.js` | Sub-agent spawning — isolated agentLoop instances (`MAX_SUB_AGENTS` concurrency) |
| `voice.js` | Voice message handling — STT (whisper.cpp), TTS (Qwen3-TTS), audio conversion |
| `tts-server.py` | Python Flask HTTP server wrapping Qwen3-TTS model |

## Key Patterns

- **Tool registration**: All tool modules call `registerTool(schema, handler)` at load time. `llm.js` requires all modules, uses generic dispatch via `getHandler(name)`.
- **Tool discovery**: Only `tool_search` is sent initially (when `TOOL_SEARCH_THRESHOLD > 0`). LLM calls `tool_search` to discover other tools dynamically.
- **LangChain messages**: `HumanMessage`, `AIMessage`, `ToolMessage`, `SystemMessage`. When multiple tool_calls in one response, push ONE `AIMessage` then N `ToolMessage`s.
- **Opt-in modules**: Browser and voice are gated by env vars (`BROWSER_ENABLED`, `VOICE_ENABLED`). They're conditionally required in `llm.js` and their handlers are conditionally registered in `bot.js`.
- **Telegram formatting**: All user-facing text goes through `safeSend`/`safeEdit` (HTML mode). Use `escapeHtml()` for user content, `mdToTelegramHtml()` for LLM output.
- **Session persistence**: JSONL files in `sessions/` dir. Message IDs tracked in `.ids` files for `/wipe` cleanup.

## Voice System (v7)

### Audio Pipeline

```
Voice IN:  Telegram .oga → ffmpeg → 16kHz mono .wav → whisper.cpp STT → text → agentLoop
Voice OUT: text → Qwen3-TTS → .wav → ffmpeg → .ogg opus → Telegram voice message
```

### Components

| Component | Port | Service | Purpose |
|-----------|------|---------|---------|
| whisper.cpp server | 8090 | `whisper-server.service` | Speech-to-text (STT) |
| Qwen3-TTS server | 8091 | `tts-server.service` | Text-to-speech (TTS) |

### whisper.cpp

- Built from source at `~/whisper.cpp/`
- Model: `ggml-small.bin` (~500MB) at `~/whisper.cpp/models/`
- API: `POST /inference` with multipart form (`file`, `response_format=json`, `temperature=0.0`)
- Health: `GET /health` returns `{"status":"ok"}`
- Service: `~/.config/systemd/user/whisper-server.service`
- Restart: `systemctl --user restart whisper-server`

### Qwen3-TTS

- Conda environment: `qwen3-tts` (Python 3.12) at `~/miniconda3/envs/qwen3-tts/`
- Model: `Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice` (~1.2GB, auto-downloaded to `~/.cache/huggingface/`)
- Runs on CPU with `torch.float32` (no CUDA — AMD Radeon 8060S)
- Latency: ~5-15s per sentence on CPU
- API: `POST /synthesize` with JSON body `{"text", "voice", "language", "instruct"}` → returns WAV audio
- Health: `GET /health` returns speakers list and model info
- Service: `~/.config/systemd/user/tts-server.service`
- Restart: `systemctl --user restart tts-server`
- Available speakers (lowercase): `aiden`, `dylan`, `eric`, `ono_anna`, `ryan`, `serena`, `sohee`, `uncle_fu`, `vivian`

### voice.js Exports

- `convertToWav(inputPath, outputPath)` — ffmpeg conversion to 16kHz mono WAV
- `convertToOggOpus(wavBuffer, outputPath)` — WAV buffer to OGG Opus file
- `transcribe(wavPath)` → `Promise<string>` — whisper.cpp STT
- `synthesize(text)` → `Promise<Buffer>` — Qwen3-TTS, returns WAV buffer
- `voice_reply` tool — registered via `registerTool()`, calls `synthesize` + `convertToOggOpus` + `callbacks.onSendVoice`

### bot.js Voice Handler

- `message:voice` handler: download `.oga` → `convertToWav` → `transcribe` → show transcript → run agentLoop
- `onSendVoice` callback: passed to agentLoop callbacks, sends OGG Opus via `ctx.replyWithVoice`
- Voice handler follows the same pattern as photo handler (reactions, typing, progress cards, error handling)
- Transcript shown to user as `<i>Transcript:</i> ...` before LLM response

## External Services

| Service | Port | How to manage |
|---------|------|---------------|
| llama.cpp (LLM) | 8080 | `systemctl --user restart llama-server` |
| llama.cpp (embed) | 8081 | `systemctl --user restart llama-embedding` |
| SearXNG (search) | 8888 | `docker compose up -d` (in project root) |
| whisper.cpp (STT) | 8090 | `systemctl --user restart whisper-server` |
| Qwen3-TTS (TTS) | 8091 | `systemctl --user restart tts-server` |

## Environment Variables

### Core
| Variable | Default | Description |
|----------|---------|-------------|
| `TELEGRAM_BOT_TOKEN` | — | Telegram bot API token (required) |
| `LLAMA_URL` | `http://127.0.0.1:8080` | llama.cpp server URL |
| `SYSTEM_PROMPT` | "You are Kronos..." | Base system prompt |
| `ALLOWED_USERS` | — | Comma-separated Telegram user IDs (empty = open) |
| `ADMIN_USERS` | — | Comma-separated admin user IDs |
| `MAX_HISTORY` | `20` | Max messages in session history |
| `MAX_TOOL_ITERATIONS` | `10` | Max tool call rounds per request |
| `TOOL_SEARCH_THRESHOLD` | `0` | If tools > threshold, use tool_search discovery |

### Terminal
| Variable | Default | Description |
|----------|---------|-------------|
| `COMMAND_TIMEOUT_MS` | `30000` | Default command timeout |
| `MAX_COMMAND_TIMEOUT` | `300` | Max timeout in seconds |
| `MAX_OUTPUT_CHARS` | `8000` | Max output chars returned to LLM |
| `BG_PROCESS_MAX` | `10` | Max background processes |
| `AUTO_BG_YIELD_MS` | `10000` | Auto-background threshold |

### Web
| Variable | Default | Description |
|----------|---------|-------------|
| `SEARXNG_URL` | `http://127.0.0.1:8888` | Local SearXNG instance |
| `JINA_API_KEY` | — | Jina API key for web fetch |

### Files
| Variable | Default | Description |
|----------|---------|-------------|
| `FILE_SANDBOX_ROOTS` | — | Comma-separated allowed paths |

### Scheduling
| Variable | Default | Description |
|----------|---------|-------------|
| `MAX_CRON_JOBS` | `50` | Max concurrent cron jobs |
| `HEARTBEAT_INTERVAL_MIN` | `30` | Heartbeat check-in interval |
| `HEARTBEAT_CHAT_ID` | — | Chat ID for heartbeat messages |

### Browser (opt-in)
| Variable | Default | Description |
|----------|---------|-------------|
| `BROWSER_ENABLED` | `false` | Enable browser automation tools |
| `BROWSER_TIMEOUT_MS` | `30000` | Browser action timeout |

### Delegation
| Variable | Default | Description |
|----------|---------|-------------|
| `MAX_SUB_AGENTS` | `2` | Max concurrent sub-agents |

### Telegram UX
| Variable | Default | Description |
|----------|---------|-------------|
| `REACTIONS_ENABLED` | `true` | Emoji reactions on messages |
| `PROGRESS_CARDS_ENABLED` | `true` | Multi-step progress cards |
| `INLINE_KEYBOARDS_ENABLED` | `true` | Post-response action buttons |

### AI Pipeline
| Variable | Default | Description |
|----------|---------|-------------|
| `LLAMA_TEMPERATURE` | `0.6` | LLM temperature |
| `LLAMA_TOP_P` | `0.9` | LLM top-p sampling |
| `LLM_MAX_RETRIES` | `3` | Retry count with exponential backoff |
| `CONTEXT_BUDGET_TOKENS` | `8000` | Token budget for context compression |
| `SUMMARIZE_ON_CLEAR` | `false` | Summarize conversation on /clear |
| `SELF_REFLECTION_ENABLED` | `false` | LLM self-reflection after tool use |
| `SELF_REFLECTION_MIN_TOOLS` | `3` | Min tool calls to trigger reflection |

### Voice (opt-in)
| Variable | Default | Description |
|----------|---------|-------------|
| `VOICE_ENABLED` | `false` | Enable voice message handling (STT + TTS) |
| `WHISPER_URL` | `http://127.0.0.1:8090` | whisper.cpp HTTP server URL |
| `TTS_URL` | `http://127.0.0.1:8091` | Qwen3-TTS HTTP server URL |
| `TTS_VOICE` | `ryan` | Default TTS speaker voice |

## Data Directories

| Path | Purpose |
|------|---------|
| `sessions/` | JSONL session files + `.ids` message ID tracking |
| `memory/` | `MEMORY.md` long-term memory + `.vectors.json` index |
| `skills/` | Skill `.md` files with YAML frontmatter |
| `data/cron-jobs.json` | Persisted cron job definitions |
| `data/media/` | Downloaded photos and voice files (temporary) |

## Running

```bash
# Start the bot
node bot.js

# Or use npm
npm start
```

Ensure all required services are running first:
```bash
systemctl --user status llama-server whisper-server tts-server
docker compose ps  # SearXNG
```
