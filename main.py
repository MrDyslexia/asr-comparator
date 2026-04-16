import asyncio
import json
import logging
import os
from math import gcd
from contextlib import asynccontextmanager

import numpy as np
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
)
logger = logging.getLogger(__name__)

# ------------------------------------------------------------------ #
# Shared audio utility                                                 #
# ------------------------------------------------------------------ #

def resample_to_16k(audio: np.ndarray, orig_sr: int) -> np.ndarray:
    """Resample float32 mono audio to 16 kHz using polyphase method."""
    if orig_sr == 16000:
        return audio
    from scipy.signal import resample_poly
    g = gcd(16000, orig_sr)
    return resample_poly(audio, 16000 // g, orig_sr // g).astype(np.float32)


# ------------------------------------------------------------------ #
# Global model handles — loaded once at startup                        #
# ------------------------------------------------------------------ #

_moonshine_path: str | None = None
_moonshine_arch: int | None = None
_vosk_model = None           # vosk.Model instance


def _resolve_moonshine_info(info) -> tuple[str, int]:
    if isinstance(info, (list, tuple)) and len(info) >= 2:
        return str(info[0]), int(info[1])
    for pa in ("path", "model_path"):
        for aa in ("arch", "model_arch"):
            if hasattr(info, pa) and hasattr(info, aa):
                return str(getattr(info, pa)), int(getattr(info, aa))
    raise ValueError(f"Cannot parse moonshine model info: {type(info)}, attrs={dir(info)}")


def _find_vosk_model() -> str:
    candidates = [
        os.environ.get("VOSK_MODEL_PATH", ""),
        "vosk-model-es-0.42",
        "models/vosk-model-es-0.42",
    ]
    for p in candidates:
        if p and os.path.isdir(p):
            return p
    raise FileNotFoundError(
        "Vosk model not found. Download it with:\n"
        "  wget https://alphacephei.com/vosk/models/vosk-model-es-0.42.zip\n"
        "  unzip vosk-model-es-0.42.zip\n"
        "and place the folder next to main.py, or set VOSK_MODEL_PATH."
    )


@asynccontextmanager
async def lifespan(app: FastAPI):
    global _moonshine_path, _moonshine_arch, _vosk_model

    # --- Moonshine ---
    logger.info("Loading Moonshine model (es)…")
    try:
        from moonshine_voice import get_model_for_language
        info = await asyncio.to_thread(get_model_for_language, "es")
        _moonshine_path, _moonshine_arch = _resolve_moonshine_info(info)
        logger.info("Moonshine ready  path=%s  arch=%s", _moonshine_path, _moonshine_arch)
    except Exception:
        logger.exception("Failed to load Moonshine model")
        raise

    # --- Vosk ---
    logger.info("Loading Vosk model…")
    try:
        import vosk
        vosk.SetLogLevel(-1)          # suppress verbose Kaldi logs
        model_path = _find_vosk_model()
        _vosk_model = await asyncio.to_thread(vosk.Model, model_path)
        logger.info("Vosk ready  path=%s", model_path)
    except Exception:
        logger.exception("Failed to load Vosk model")
        raise

    yield


app = FastAPI(title="ASR Comparator", lifespan=lifespan)
app.mount("/static", StaticFiles(directory="static"), name="static")


@app.get("/")
async def root():
    return FileResponse("static/index.html")


@app.get("/health")
async def health():
    return {
        "moonshine": _moonshine_path is not None,
        "vosk": _vosk_model is not None,
    }


# ------------------------------------------------------------------ #
# Moonshine WebSocket                                                  #
# ------------------------------------------------------------------ #

@app.websocket("/ws/moonshine")
async def ws_moonshine(websocket: WebSocket):
    await websocket.accept()
    logger.info("[moonshine] client connected")

    loop = asyncio.get_running_loop()
    queue: asyncio.Queue[dict | None] = asyncio.Queue()

    from moonshine_voice import Transcriber, TranscriptEventListener
    from moonshine_voice.transcriber import ModelArch

    class _Listener(TranscriptEventListener):
        def on_line_started(self, event):
            self._push("partial", event.line.text or "")

        def on_line_text_changed(self, event):
            self._push("partial", event.line.text or "")

        def on_line_completed(self, event):
            self._push("final", event.line.text or "")

        def _push(self, kind: str, text: str):
            loop.call_soon_threadsafe(queue.put_nowait, {"type": kind, "text": text})

    transcriber = Transcriber(
        model_path=_moonshine_path,
        model_arch=ModelArch(_moonshine_arch),
    )
    stream = transcriber.create_stream(update_interval=0.25)
    stream.add_listener(_Listener())
    stream.start()

    sample_rate = 44100

    async def relay():
        while True:
            msg = await queue.get()
            if msg is None:
                break
            try:
                await websocket.send_text(json.dumps(msg, ensure_ascii=False))
            except Exception:
                break

    relay_task = asyncio.create_task(relay())

    try:
        while True:
            msg = await websocket.receive()
            if "text" in msg:
                try:
                    p = json.loads(msg["text"])
                    if p.get("type") == "config":
                        sample_rate = int(p.get("sample_rate", 44100))
                except (json.JSONDecodeError, ValueError):
                    pass
            elif "bytes" in msg:
                audio = np.frombuffer(msg["bytes"], dtype=np.float32).copy()
                await asyncio.to_thread(stream.add_audio, audio, sample_rate)
    except WebSocketDisconnect:
        logger.info("[moonshine] client disconnected")
    except Exception:
        logger.exception("[moonshine] WebSocket error")
    finally:
        try:
            stream.stop()
            stream.close()
        except Exception:
            pass
        await queue.put(None)
        await relay_task


# ------------------------------------------------------------------ #
# Vosk WebSocket                                                       #
# ------------------------------------------------------------------ #

@app.websocket("/ws/vosk")
async def ws_vosk(websocket: WebSocket):
    await websocket.accept()
    logger.info("[vosk] client connected")

    import vosk

    rec = vosk.KaldiRecognizer(_vosk_model, 16000)
    sample_rate = 44100

    async def process_chunk(audio_f32: np.ndarray) -> tuple[str, str] | None:
        """Resample, convert to int16, run Vosk inference. Returns (kind, text) or None."""
        audio_16k = await asyncio.to_thread(resample_to_16k, audio_f32, sample_rate)
        audio_i16 = (audio_16k * 32767.0).clip(-32768, 32767).astype(np.int16)
        raw = audio_i16.tobytes()

        def _infer():
            if rec.AcceptWaveform(raw):
                r = json.loads(rec.Result())
                return "final", r.get("text", "")
            else:
                r = json.loads(rec.PartialResult())
                return "partial", r.get("partial", "")

        kind, text = await asyncio.to_thread(_infer)
        return (kind, text) if text.strip() else None

    try:
        while True:
            msg = await websocket.receive()
            if "text" in msg:
                try:
                    p = json.loads(msg["text"])
                    if p.get("type") == "config":
                        sample_rate = int(p.get("sample_rate", 44100))
                except (json.JSONDecodeError, ValueError):
                    pass
            elif "bytes" in msg:
                audio = np.frombuffer(msg["bytes"], dtype=np.float32).copy()
                result = await process_chunk(audio)
                if result:
                    kind, text = result
                    await websocket.send_text(
                        json.dumps({"type": kind, "text": text}, ensure_ascii=False)
                    )
    except WebSocketDisconnect:
        logger.info("[vosk] client disconnected")
    except Exception:
        logger.exception("[vosk] WebSocket error")
    finally:
        # Flush any remaining audio
        try:
            r = json.loads(rec.FinalResult())
            text = r.get("text", "").strip()
            if text:
                await websocket.send_text(
                    json.dumps({"type": "final", "text": text}, ensure_ascii=False)
                )
        except Exception:
            pass
        logger.info("[vosk] connection cleaned up")


if __name__ == "__main__":
    import uvicorn
    uvicorn.run("main:app", host="0.0.0.0", port=3000, reload=False)
