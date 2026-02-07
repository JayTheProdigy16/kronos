"""
tts-server.py -- Lightweight HTTP server wrapping Qwen3-TTS
Provides POST /synthesize and GET /health endpoints.
Runs on CPU (torch.float32) for AMD GPU systems without CUDA.
"""

import os
import io
import torch
import soundfile as sf
from flask import Flask, request, send_file, jsonify
from qwen_tts import Qwen3TTSModel

app = Flask(__name__)

MODEL_ID = os.environ.get("TTS_MODEL", "Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice")
DEVICE = os.environ.get("TTS_DEVICE", "cpu")
HOST = os.environ.get("TTS_HOST", "127.0.0.1")
PORT = int(os.environ.get("TTS_PORT", "8091"))

print(f"Loading Qwen3-TTS model: {MODEL_ID} on {DEVICE}...")
model = Qwen3TTSModel.from_pretrained(
    MODEL_ID,
    device_map=DEVICE,
    dtype=torch.float32,
)
print(f"Model loaded. Supported speakers: {model.get_supported_speakers()}")


@app.route("/synthesize", methods=["POST"])
def synthesize():
    data = request.json or {}
    text = data.get("text", "")
    speaker = data.get("voice", "Ryan")
    language = data.get("language", "Auto")
    instruct = data.get("instruct", "")

    if not text.strip():
        return jsonify({"error": "No text provided"}), 400

    try:
        kwargs = dict(
            text=text,
            language=language,
            speaker=speaker,
        )
        if instruct:
            kwargs["instruct"] = instruct

        wavs, sr = model.generate_custom_voice(**kwargs)

        buf = io.BytesIO()
        sf.write(buf, wavs[0], sr, format="WAV")
        buf.seek(0)
        return send_file(buf, mimetype="audio/wav")
    except Exception as e:
        return jsonify({"error": str(e)}), 500


@app.route("/health")
def health():
    return jsonify({
        "status": "ok",
        "model": MODEL_ID,
        "device": DEVICE,
        "speakers": model.get_supported_speakers(),
    })


if __name__ == "__main__":
    app.run(host=HOST, port=PORT)
