/**
 * voice.js -- Bidirectional voice messages (STT + TTS)
 * STT: whisper.cpp HTTP server (converts speech to text)
 * TTS: Qwen3-TTS HTTP server (converts text to speech)
 * Tools: voice_reply
 */

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const { registerTool } = require("./tools");

const WHISPER_URL = process.env.WHISPER_URL || "http://127.0.0.1:8090";
const TTS_URL = process.env.TTS_URL || "http://127.0.0.1:8091";
const TTS_VOICE = process.env.TTS_VOICE || "ryan";

const tmpDir = path.join(__dirname, "data", "media");

// --- Audio conversion ---

/**
 * Convert any audio file to 16kHz mono WAV (required by whisper.cpp).
 */
function convertToWav(inputPath, outputPath) {
  execFileSync("ffmpeg", [
    "-y", "-i", inputPath,
    "-ar", "16000", "-ac", "1", "-f", "wav",
    outputPath,
  ], { timeout: 30000 });
}

/**
 * Convert WAV buffer to OGG Opus (required by Telegram voice messages).
 */
function convertToOggOpus(wavBuffer, outputPath) {
  const tmpWav = outputPath + ".tmp.wav";
  fs.writeFileSync(tmpWav, wavBuffer);
  try {
    execFileSync("ffmpeg", [
      "-y", "-i", tmpWav,
      "-c:a", "libopus", "-b:a", "64k",
      outputPath,
    ], { timeout: 30000 });
  } finally {
    try { fs.unlinkSync(tmpWav); } catch {}
  }
  return outputPath;
}

// --- STT via whisper.cpp server ---

/**
 * Transcribe a WAV file using the whisper.cpp HTTP server.
 * @param {string} wavPath - Path to 16kHz mono WAV file
 * @returns {Promise<string>} Transcribed text
 */
async function transcribe(wavPath) {
  const form = new FormData();
  form.append("file", new Blob([fs.readFileSync(wavPath)]), "audio.wav");
  form.append("response_format", "json");
  form.append("temperature", "0.0");

  const res = await fetch(`${WHISPER_URL}/inference`, {
    method: "POST",
    body: form,
  });

  if (!res.ok) throw new Error(`Whisper error: ${res.status}`);
  const data = await res.json();
  return data.text?.trim() || "";
}

// --- TTS via Qwen3-TTS server ---

/**
 * Synthesize text to speech using the Qwen3-TTS HTTP server.
 * @param {string} text - Text to speak
 * @returns {Promise<Buffer>} WAV audio buffer
 */
async function synthesize(text) {
  const res = await fetch(`${TTS_URL}/synthesize`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text, voice: TTS_VOICE }),
  });

  if (!res.ok) throw new Error(`TTS error: ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

// --- Tool: voice_reply ---

registerTool(
  {
    type: "function",
    function: {
      name: "voice_reply",
      description:
        "Send a voice message reply to the user. Use when the user sent a voice message or explicitly asks for a voice/audio response.",
      parameters: {
        type: "object",
        properties: {
          text: {
            type: "string",
            description: "The text to speak aloud as a voice message",
          },
        },
        required: ["text"],
      },
    },
  },
  async (args, callbacks) => {
    if (!args.text) return "Error: no text provided.";

    // Ensure media dir exists
    if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true });

    const wavBuffer = await synthesize(args.text);
    const oggPath = path.join(tmpDir, `voice-${Date.now()}.ogg`);
    convertToOggOpus(wavBuffer, oggPath);

    try {
      if (callbacks.onSendVoice) {
        await callbacks.onSendVoice(oggPath);
      } else {
        return "Error: voice sending not available in this context.";
      }
    } finally {
      try { fs.unlinkSync(oggPath); } catch {}
    }

    return "Voice message sent.";
  }
);

module.exports = { convertToWav, transcribe, synthesize, convertToOggOpus };
