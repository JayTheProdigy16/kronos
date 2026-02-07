#!/usr/bin/env bash
set -euo pipefail

# === Colors ===
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
CYAN='\033[0;36m'
NC='\033[0m' # No Color

info()  { echo -e "${BLUE}[INFO]${NC} $*"; }
ok()    { echo -e "${GREEN}[OK]${NC} $*"; }
warn()  { echo -e "${YELLOW}[WARN]${NC} $*"; }
err()   { echo -e "${RED}[ERROR]${NC} $*"; }
step()  { echo -e "\n${CYAN}=== Step $1: $2 ===${NC}"; }

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

echo -e "${CYAN}"
echo "  _  __                          "
echo " | |/ /_ __ ___  _ __   ___  ___"
echo " | ' /| '__/ _ \\| '_ \\ / _ \\/ __|"
echo " | . \\| | | (_) | | | | (_) \\__ \\"
echo " |_|\\_\\_|  \\___/|_| |_|\\___/|___/"
echo -e "${NC}"
echo "Kronos Setup Script"
echo "==================="
echo ""

# ============================================================
# Step 1: System Packages
# ============================================================
step 1 "System Packages"

install_packages() {
    local missing=()
    for cmd in node npm ffmpeg git cmake g++; do
        if ! command -v "$cmd" &>/dev/null; then
            missing+=("$cmd")
        fi
    done

    if [ ${#missing[@]} -eq 0 ]; then
        ok "All required system packages are installed"
        return
    fi

    warn "Missing commands: ${missing[*]}"

    if command -v dnf &>/dev/null; then
        info "Installing via dnf..."
        sudo dnf install -y nodejs npm ffmpeg cmake gcc-c++ git
    elif command -v apt-get &>/dev/null; then
        info "Installing via apt..."
        sudo apt-get update
        sudo apt-get install -y nodejs npm ffmpeg cmake g++ git
    elif command -v pacman &>/dev/null; then
        info "Installing via pacman..."
        sudo pacman -S --noconfirm nodejs npm ffmpeg cmake gcc git
    elif command -v brew &>/dev/null; then
        info "Installing via brew..."
        brew install node ffmpeg cmake git
    else
        err "No supported package manager found. Please install manually: ${missing[*]}"
        exit 1
    fi

    ok "System packages installed"
}

install_packages

# Verify Node.js version
NODE_VERSION=$(node -v | sed 's/v//' | cut -d. -f1)
if [ "$NODE_VERSION" -lt 18 ]; then
    err "Node.js 18+ required (found v$(node -v))"
    exit 1
fi
ok "Node.js $(node -v) detected"

# ============================================================
# Step 2: npm install
# ============================================================
step 2 "Node.js Dependencies"

if [ -d "node_modules" ] && [ -f "node_modules/.package-lock.json" ]; then
    ok "node_modules already exists, running npm install to update..."
fi
npm install
ok "Dependencies installed"

# ============================================================
# Step 3: Create Directories
# ============================================================
step 3 "Data Directories"

for dir in sessions memory skills data/media; do
    if [ -d "$dir" ]; then
        ok "$dir/ already exists"
    else
        mkdir -p "$dir"
        ok "Created $dir/"
    fi
done

# Create empty memory file if it doesn't exist
if [ ! -f "memory/MEMORY.md" ]; then
    touch memory/MEMORY.md
    ok "Created empty memory/MEMORY.md"
fi

# ============================================================
# Step 4: Generate .env
# ============================================================
step 4 "Environment Configuration"

if [ -f ".env" ]; then
    ok ".env already exists — skipping"
    warn "To reconfigure, delete .env and re-run setup.sh"
else
    info "Let's configure your Kronos instance."
    echo ""

    # Telegram Bot Token
    read -rp "Telegram Bot Token (from @BotFather): " BOT_TOKEN
    if [ -z "$BOT_TOKEN" ]; then
        err "Bot token is required"
        exit 1
    fi

    # LLM URL
    read -rp "LLM API URL [http://127.0.0.1:8080]: " LLM_URL
    LLM_URL="${LLM_URL:-http://127.0.0.1:8080}"

    # Allowed users
    read -rp "Allowed Telegram user IDs (comma-separated, empty = open): " ALLOWED
    read -rp "Admin user IDs (comma-separated, empty = none): " ADMINS

    # File sandbox
    read -rp "File sandbox roots [$(pwd)]: " SANDBOX
    SANDBOX="${SANDBOX:-$(pwd)}"

    # Copy template and fill in values
    cp .env.example .env
    sed -i "s|your_telegram_bot_token_here|${BOT_TOKEN}|" .env
    sed -i "s|LLAMA_URL=http://127.0.0.1:8080|LLAMA_URL=${LLM_URL}|" .env
    sed -i "s|^ALLOWED_USERS=.*|ALLOWED_USERS=${ALLOWED}|" .env
    sed -i "s|^ADMIN_USERS=.*|ADMIN_USERS=${ADMINS}|" .env
    sed -i "s|FILE_SANDBOX_ROOTS=~/kronos|FILE_SANDBOX_ROOTS=${SANDBOX}|" .env

    ok ".env created"
fi

# ============================================================
# Step 5: SearXNG (Web Search)
# ============================================================
step 5 "SearXNG (Web Search)"

if ! command -v docker &>/dev/null; then
    warn "Docker not found — skipping SearXNG setup"
    warn "Web search will not be available. Install Docker and run: docker compose up -d"
elif docker compose ps 2>/dev/null | grep -q "searxng"; then
    ok "SearXNG is already running"
else
    read -rp "Start SearXNG web search? [Y/n]: " START_SEARX
    START_SEARX="${START_SEARX:-Y}"
    if [[ "$START_SEARX" =~ ^[Yy] ]]; then
        if [ -f "docker-compose.yml" ]; then
            docker compose up -d
            ok "SearXNG started"
        else
            warn "docker-compose.yml not found — skipping"
        fi
    else
        info "Skipping SearXNG"
    fi
fi

# ============================================================
# Step 6: Voice Setup (Optional)
# ============================================================
step 6 "Voice Setup (Optional)"

read -rp "Set up voice messages (STT + TTS)? [y/N]: " SETUP_VOICE
SETUP_VOICE="${SETUP_VOICE:-N}"

if [[ "$SETUP_VOICE" =~ ^[Yy] ]]; then
    # --- whisper.cpp ---
    info "Setting up whisper.cpp (speech-to-text)..."

    WHISPER_DIR="$HOME/whisper.cpp"
    if [ -f "$WHISPER_DIR/build/bin/whisper-server" ]; then
        ok "whisper.cpp already built"
    else
        if [ ! -d "$WHISPER_DIR" ]; then
            info "Cloning whisper.cpp..."
            git clone https://github.com/ggerganov/whisper.cpp.git "$WHISPER_DIR"
        fi
        info "Building whisper.cpp..."
        cd "$WHISPER_DIR"
        cmake -B build
        cmake --build build --config Release
        cd "$SCRIPT_DIR"
        ok "whisper.cpp built"
    fi

    # Download model
    if [ -f "$WHISPER_DIR/models/ggml-small.bin" ]; then
        ok "Whisper model already downloaded"
    else
        info "Downloading whisper small model (~500MB)..."
        cd "$WHISPER_DIR"
        bash models/download-ggml-model.sh small
        cd "$SCRIPT_DIR"
        ok "Model downloaded"
    fi

    # Install whisper systemd service
    SYSTEMD_DIR="$HOME/.config/systemd/user"
    mkdir -p "$SYSTEMD_DIR"
    if [ -f "$SYSTEMD_DIR/whisper-server.service" ]; then
        ok "whisper-server.service already installed"
    else
        cp services/whisper-server.service "$SYSTEMD_DIR/"
        systemctl --user daemon-reload
        systemctl --user enable whisper-server
        ok "whisper-server.service installed"
    fi

    # Start whisper
    if systemctl --user is-active whisper-server &>/dev/null; then
        ok "whisper-server is running"
    else
        systemctl --user start whisper-server
        ok "whisper-server started"
    fi

    # --- Qwen3-TTS ---
    info "Setting up Qwen3-TTS (text-to-speech)..."

    if command -v conda &>/dev/null; then
        if conda info --envs 2>/dev/null | grep -q "qwen3-tts"; then
            ok "conda env qwen3-tts already exists"
        else
            info "Creating conda environment..."
            conda create -n qwen3-tts python=3.12 -y
            info "Installing Python dependencies..."
            eval "$(conda shell.bash hook)"
            conda activate qwen3-tts
            pip install flask qwen-tts soundfile torch
            conda deactivate
            ok "conda env created and dependencies installed"
        fi
    else
        warn "conda not found — skipping Qwen3-TTS setup"
        warn "Install miniconda and re-run setup.sh for TTS support"
    fi

    # Install TTS systemd service
    if [ -f "$SYSTEMD_DIR/tts-server.service" ]; then
        ok "tts-server.service already installed"
    else
        cp services/tts-server.service "$SYSTEMD_DIR/"
        systemctl --user daemon-reload
        systemctl --user enable tts-server
        ok "tts-server.service installed"
    fi

    # Start TTS
    if systemctl --user is-active tts-server &>/dev/null; then
        ok "tts-server is running"
    else
        systemctl --user start tts-server
        ok "tts-server started (model download may take a few minutes on first run)"
    fi

    # Enable voice in .env
    if [ -f ".env" ]; then
        sed -i 's/^VOICE_ENABLED=false/VOICE_ENABLED=true/' .env
        ok "VOICE_ENABLED=true set in .env"
    fi
else
    info "Skipping voice setup"
fi

# ============================================================
# Step 7: Health Checks
# ============================================================
step 7 "Health Checks"

echo ""
printf "%-20s %s\n" "Service" "Status"
printf "%-20s %s\n" "-------" "------"

# LLM
LLM_URL=$(grep "^LLAMA_URL=" .env 2>/dev/null | cut -d= -f2 || echo "http://127.0.0.1:8080")
if curl -sf "${LLM_URL}/health" &>/dev/null; then
    printf "%-20s ${GREEN}%s${NC}\n" "LLM" "healthy"
else
    printf "%-20s ${YELLOW}%s${NC}\n" "LLM" "not reachable"
fi

# SearXNG
SEARX_URL=$(grep "^SEARXNG_URL=" .env 2>/dev/null | cut -d= -f2 || echo "http://127.0.0.1:8888")
if curl -sf "${SEARX_URL}" &>/dev/null; then
    printf "%-20s ${GREEN}%s${NC}\n" "SearXNG" "healthy"
else
    printf "%-20s ${YELLOW}%s${NC}\n" "SearXNG" "not reachable"
fi

# Voice services (if enabled)
VOICE_ON=$(grep "^VOICE_ENABLED=" .env 2>/dev/null | cut -d= -f2 || echo "false")
if [ "$VOICE_ON" = "true" ]; then
    WHISPER_URL=$(grep "^WHISPER_URL=" .env 2>/dev/null | cut -d= -f2 || echo "http://127.0.0.1:8090")
    if curl -sf "${WHISPER_URL}/health" &>/dev/null; then
        printf "%-20s ${GREEN}%s${NC}\n" "Whisper STT" "healthy"
    else
        printf "%-20s ${YELLOW}%s${NC}\n" "Whisper STT" "not reachable"
    fi

    TTS_URL=$(grep "^TTS_URL=" .env 2>/dev/null | cut -d= -f2 || echo "http://127.0.0.1:8091")
    if curl -sf "${TTS_URL}/health" &>/dev/null; then
        printf "%-20s ${GREEN}%s${NC}\n" "Qwen3 TTS" "healthy"
    else
        printf "%-20s ${YELLOW}%s${NC}\n" "Qwen3 TTS" "not reachable"
    fi
fi

echo ""
ok "Setup complete!"
echo ""
info "Start Kronos with: npm start"
echo ""
