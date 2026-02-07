# Kronos

**Self-hosted Telegram AI assistant with tool calling, web search, voice messages, and more.**

![Node.js](https://img.shields.io/badge/node-%3E%3D18.0.0-brightgreen) ![License](https://img.shields.io/badge/license-Apache%202.0-blue)

## What is Kronos?

Kronos is a Telegram bot powered by any OpenAI-compatible LLM API (llama.cpp, Ollama, vLLM, OpenAI, etc.). It supports tool calling with 21+ tools, web search, file management, scheduled tasks, browser automation, sub-agent delegation, and bidirectional voice messages. All inference can run locally — no cloud AI APIs required.

## Features

- **Tool Calling** — 21 tools with dynamic discovery via `tool_search`
- **Shell Execution** — Run commands, manage background processes, interactive stdin
- **File Management** — Read, write, edit files with path sandboxing
- **Web Search** — Local SearXNG instance, page fetching via Jina + Readability
- **Scheduled Tasks** — Cron jobs with persistence, proactive heartbeat check-ins
- **Browser Automation** — Playwright-based browsing, clicking, typing, screenshots (opt-in)
- **Sub-Agent Delegation** — Spawn isolated agent loops for parallel tasks
- **Voice Messages** — Speech-to-text (whisper.cpp) + text-to-speech (Qwen3-TTS) (opt-in)
- **Long-term Memory** — Hybrid vector + BM25 search, auto-remember
- **Skills System** — Extensible `.md` skill files with keyword triggers
- **Rich Telegram UX** — Progress cards, emoji reactions, inline keyboards, HTML formatting
- **Context Management** — Token-aware compression, conversation summarization

## Quick Start

```bash
git clone https://github.com/JayTheProdigy16/kronos.git
cd kronos
./setup.sh
npm start
```

## Prerequisites

- **Node.js 18+**
- **Any OpenAI-compatible LLM API** — llama.cpp, Ollama, vLLM, OpenAI, etc.
- **Telegram Bot Token** — Create one via [@BotFather](https://t.me/BotFather)

### Optional

- **Docker** — For SearXNG web search
- **ffmpeg** — For voice message processing
- **whisper.cpp** — For speech-to-text
- **Python 3.12+ with conda** — For Qwen3-TTS text-to-speech

## Manual Installation

If you prefer not to use `setup.sh`:

```bash
# 1. Install dependencies
npm install

# 2. Create data directories
mkdir -p sessions memory skills data/media

# 3. Configure environment
cp .env.example .env
# Edit .env with your settings (at minimum: TELEGRAM_BOT_TOKEN)

# 4. Start the bot
npm start
```

### SearXNG (Web Search)

```bash
# Requires Docker
docker compose up -d
```

### Voice Setup (Optional)

See [Voice Setup](#voice-setup-optional) below for whisper.cpp and Qwen3-TTS installation.

## Configuration

Copy `.env.example` to `.env` and edit. Key variables:

| Variable | Required | Description |
|----------|----------|-------------|
| `TELEGRAM_BOT_TOKEN` | Yes | Telegram bot API token from @BotFather |
| `LLAMA_URL` | Yes | OpenAI-compatible API endpoint (default: `http://127.0.0.1:8080`) |
| `ALLOWED_USERS` | No | Comma-separated Telegram user IDs (empty = open to all) |
| `ADMIN_USERS` | No | Comma-separated admin user IDs |
| `TOOL_SEARCH_THRESHOLD` | No | Tools above this count use dynamic discovery (default: `1`) |
| `VOICE_ENABLED` | No | Enable voice messages (default: `false`) |
| `BROWSER_ENABLED` | No | Enable browser automation (default: `false`) |

See `.env.example` for the full list of configuration variables.

## Architecture

```
Telegram (grammY) --> bot.js --> llm.js (agentLoop) --> OpenAI-compatible API
                                  |
                      tools.js (central registry)
                      |-- terminal.js  (5 tools)  Shell commands, processes
                      |-- files.js     (4 tools)  File CRUD with sandboxing
                      |-- web.js       (3 tools)  Search, fetch, images
                      |-- cron.js      (3 tools)  Scheduled tasks
                      |-- browser.js   (4 tools)  Playwright automation [opt-in]
                      |-- delegate.js  (1 tool)   Sub-agent spawning
                      '-- voice.js     (1 tool)   TTS voice replies [opt-in]
```

### Source Files

| File | Purpose |
|------|---------|
| `bot.js` | Telegram bot entry point, command/message handlers |
| `llm.js` | LLM client, agent loop with tool dispatch, retry logic |
| `tools.js` | Central tool registry |
| `session.js` | Session persistence (JSONL), message history |
| `auth.js` | User allowlist/admin checks |
| `format.js` | HTML formatting for Telegram |
| `context.js` | Token estimation, context compression |
| `terminal.js` | Shell execution, background processes |
| `files.js` | File CRUD with path sandboxing |
| `web.js` | Web search (SearXNG), page fetch |
| `cron.js` | Scheduled tasks via croner |
| `heartbeat.js` | Proactive LLM check-ins |
| `skills.js` | Skill loading from `.md` files |
| `memory.js` | Long-term memory with hybrid search |
| `browser.js` | Playwright browser automation |
| `delegate.js` | Sub-agent spawning |
| `voice.js` | Voice STT/TTS handling |
| `tts-server.py` | Python Flask TTS server wrapping Qwen3-TTS |

## Voice Setup (Optional)

Voice requires two services: whisper.cpp for speech-to-text and Qwen3-TTS for text-to-speech.

### whisper.cpp (STT)

```bash
# Build from source
git clone https://github.com/ggerganov/whisper.cpp.git ~/whisper.cpp
cd ~/whisper.cpp && cmake -B build && cmake --build build --config Release

# Download model
bash models/download-ggml-model.sh small

# Install systemd service
cp services/whisper-server.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now whisper-server
```

### Qwen3-TTS (TTS)

```bash
# Create conda environment
conda create -n qwen3-tts python=3.12 -y
conda activate qwen3-tts
pip install flask qwen-tts soundfile torch

# Install systemd service
cp services/tts-server.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now tts-server
```

### Enable Voice

Set in `.env`:
```
VOICE_ENABLED=true
```

Available TTS voices: `aiden`, `dylan`, `eric`, `ono_anna`, `ryan`, `serena`, `sohee`, `uncle_fu`, `vivian`

## Commands

| Command | Description |
|---------|-------------|
| `/start` | Show welcome message and commands |
| `/clear` | Reset conversation context |
| `/wipe` | Clear context and delete messages |
| `/remember <text>` | Save a fact to long-term memory |
| `/forget [text]` | Remove matching memory entries |
| `/memory` | Display current memory |
| `/skills` | List available skills |
| `/status` | Show system status |
| `/userid` | Show your Telegram user ID |

## Data Directories

| Path | Purpose |
|------|---------|
| `sessions/` | JSONL session files |
| `memory/` | Long-term memory and vector index |
| `skills/` | Skill `.md` files |
| `data/` | Cron jobs, media files |

## License

[Apache License 2.0](LICENSE)
