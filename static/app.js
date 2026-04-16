/* ================================================================== */
/* AudioWorklet processor (injected as Blob URL)                       */
/* Flushes ~100 ms of raw Float32 PCM to the main thread.             */
/* ================================================================== */
const WORKLET_CODE = `
class AudioCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buf = [];
    this._flushAt = Math.ceil(sampleRate * 0.1); // 100 ms
  }
  process(inputs) {
    const ch = inputs[0]?.[0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) this._buf.push(ch[i]);
    if (this._buf.length >= this._flushAt) {
      const chunk = new Float32Array(this._buf.splice(0, this._flushAt));
      this.port.postMessage(chunk.buffer, [chunk.buffer]);
    }
    return true;
  }
}
registerProcessor('audio-capture', AudioCapture);
`;

/* ================================================================== */
/* ModelUI — manages one ASR model's WebSocket + panel UI              */
/* ================================================================== */
class ModelUI {
  /**
   * @param {object} opts
   * @param {string} opts.wsPath   - e.g. "/ws/moonshine"
   * @param {string} opts.boxId    - transcript box element id
   * @param {string} opts.avgId    - avg latency element id
   * @param {string} opts.dotId    - panel status dot element id
   */
  constructor({ wsPath, boxId, avgId, dotId }) {
    this.wsPath          = wsPath;
    this.box             = document.getElementById(boxId);
    this.avgEl           = document.getElementById(avgId);
    this.panelDot        = document.getElementById(dotId);

    this.ws              = null;
    this.ready           = false;      // WS open + model loaded
    this.latencies       = [];
    this.segmentStart    = null;

    this._connect();
  }

  /* ---------------------------------------------------------------- */
  /* WebSocket lifecycle                                               */
  /* ---------------------------------------------------------------- */

  _connect() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    this.ws = new WebSocket(`${proto}://${location.host}${this.wsPath}`);
    this.ws.binaryType = 'arraybuffer';

    this.ws.addEventListener('open', () => {
      this.ready = true;
      this._setPanelDot('active');
      onModelReady();         // global signal — check if all models are ready
    });

    this.ws.addEventListener('close', () => {
      this.ready = false;
      this._setPanelDot('error');
    });

    this.ws.addEventListener('error', () => {
      this._setPanelDot('error');
    });

    this.ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if      (msg.type === 'partial') this._upsertPartial(msg.text);
        else if (msg.type === 'final')   this._commitFinal(msg.text);
        else if (msg.type === 'error')   console.error(this.wsPath, msg.message);
      } catch { /* ignore malformed */ }
    });
  }

  sendConfig(sampleRate) {
    if (this.ws?.readyState === WebSocket.OPEN)
      this.ws.send(JSON.stringify({ type: 'config', sample_rate: sampleRate }));
  }

  sendAudio(buffer) {
    if (this.ws?.readyState === WebSocket.OPEN)
      this.ws.send(buffer);
  }

  /* ---------------------------------------------------------------- */
  /* Bubble rendering                                                  */
  /* ---------------------------------------------------------------- */

  _removePlaceholder() {
    this.box.querySelector('.placeholder')?.remove();
  }

  _upsertPartial(text) {
    if (!text.trim()) return;
    this._removePlaceholder();
    this._setPanelDot('partial');

    let bubble = this.box.querySelector('.bubble--partial');
    if (!bubble) {
      this.segmentStart = Date.now();
      bubble = document.createElement('div');
      bubble.className = 'bubble bubble--partial';
      bubble.innerHTML = `<div class="bubble-body"><span class="bubble-text"></span></div>`;
      this.box.appendChild(bubble);
    }
    bubble.querySelector('.bubble-text').textContent = text;
    this.box.scrollTop = this.box.scrollHeight;
  }

  _commitFinal(text) {
    const trimmed = text.trim();
    const latencyMs = this.segmentStart ? Date.now() - this.segmentStart : null;
    this.segmentStart = null;

    this.box.querySelector('.bubble--partial')?.remove();
    this._setPanelDot('active');

    if (!trimmed) return;
    this._removePlaceholder();

    const bubble = document.createElement('div');
    bubble.className = 'bubble bubble--final';
    const lat = latencyMs !== null ? `${latencyMs} ms` : '';
    bubble.innerHTML = `<div class="bubble-body">
      <span class="bubble-text"></span>
      <span class="bubble-latency">${lat}</span>
    </div>`;
    bubble.querySelector('.bubble-text').textContent = trimmed;
    this.box.appendChild(bubble);
    this.box.scrollTop = this.box.scrollHeight;

    if (latencyMs !== null) {
      this.latencies.push(latencyMs);
      this._updateAvg();
    }
  }

  _updateAvg() {
    if (!this.latencies.length) return;
    const avg = Math.round(this.latencies.reduce((a, b) => a + b, 0) / this.latencies.length);
    this.avgEl.textContent = `prom ${avg} ms`;
    this.avgEl.classList.remove('hidden', 'fast', 'slow');
    this.avgEl.classList.add(avg < 800 ? 'fast' : 'slow');
  }

  clear() {
    this.box.innerHTML = '<p class="placeholder">Esperando transcripcion...</p>';
    this.latencies = [];
    this.segmentStart = null;
    this.avgEl.textContent = 'prom —';
    this.avgEl.classList.add('hidden');
    this.avgEl.classList.remove('fast', 'slow');
    this._setPanelDot(this.ready ? 'active' : 'error');
  }

  allText() {
    return [...this.box.querySelectorAll('.bubble--final, .bubble--partial')]
      .map(b => b.querySelector('.bubble-text')?.textContent.trim())
      .filter(Boolean)
      .join('\n');
  }

  /* ---------------------------------------------------------------- */
  /* Panel dot helper                                                  */
  /* ---------------------------------------------------------------- */
  _setPanelDot(state) {
    this.panelDot.className = `panel-dot ${state}`;
  }
}

/* ================================================================== */
/* Global DOM references                                               */
/* ================================================================== */
const btnRecord  = document.getElementById('btn-record');
const btnLabel   = document.getElementById('btn-label');
const iconMic    = document.getElementById('icon-mic');
const iconStop   = document.getElementById('icon-stop');
const dot        = document.getElementById('dot');
const statusText = document.getElementById('status-text');
const meterWrap  = document.getElementById('meter-wrap');
const meterFill  = document.getElementById('meter-fill');
const btnClear   = document.getElementById('btn-clear');
const btnCopy    = document.getElementById('btn-copy');

/* ================================================================== */
/* Model instances                                                      */
/* ================================================================== */
const models = [
  new ModelUI({ wsPath: '/ws/moonshine', boxId: 'box-moonshine', avgId: 'avg-moonshine', dotId: 'dot-moonshine' }),
  new ModelUI({ wsPath: '/ws/vosk',      boxId: 'box-vosk',      avgId: 'avg-vosk',      dotId: 'dot-vosk'      }),
];

let readyCount = 0;
function onModelReady() {
  readyCount++;
  if (readyCount >= models.length) {
    setStatus('connected', 'Todos los modelos listos');
    btnRecord.disabled = false;
  } else {
    setStatus('idle', `Cargando modelos (${readyCount}/${models.length})…`);
  }
}

/* ================================================================== */
/* Audio capture                                                        */
/* ================================================================== */
let audioCtx     = null;
let workletNode  = null;
let analyserNode = null;
let mediaStream  = null;
let meterRafId   = null;
let recording    = false;

async function startRecording() {
  try {
    mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
  } catch (err) {
    setStatus('error', `Sin acceso al microfono: ${err.message}`);
    return;
  }

  audioCtx = new AudioContext();
  const sampleRate = audioCtx.sampleRate;

  // Inform all models of the sample rate
  models.forEach(m => m.sendConfig(sampleRate));

  // Inject worklet
  const blob    = new Blob([WORKLET_CODE], { type: 'application/javascript' });
  const blobURL = URL.createObjectURL(blob);
  await audioCtx.audioWorklet.addModule(blobURL);
  URL.revokeObjectURL(blobURL);

  // Audio graph: source → analyser → worklet (no playback)
  const source = audioCtx.createMediaStreamSource(mediaStream);
  analyserNode = audioCtx.createAnalyser();
  analyserNode.fftSize = 256;
  workletNode  = new AudioWorkletNode(audioCtx, 'audio-capture');

  source.connect(analyserNode);
  analyserNode.connect(workletNode);

  // Distribute PCM chunks to all models
  workletNode.port.onmessage = (ev) => {
    // Each model needs its own copy of the ArrayBuffer
    models.forEach(m => {
      const copy = ev.data.slice(0);   // clone so each send owns its buffer
      m.sendAudio(copy);
    });
  };

  startMeter();
  recording = true;
  setRecordingUI(true);
  setStatus('recording', 'Grabando...');
}

function stopRecording() {
  recording = false;
  stopMeter();

  workletNode?.disconnect();
  analyserNode?.disconnect();
  workletNode?.port.close();
  mediaStream?.getTracks().forEach(t => t.stop());
  audioCtx?.close();
  audioCtx = null;

  setRecordingUI(false);
  setStatus('connected', 'Grabacion detenida');
}

/* ================================================================== */
/* Volume meter                                                         */
/* ================================================================== */
function startMeter() {
  meterWrap.classList.add('visible');
  const buf = new Uint8Array(analyserNode.frequencyBinCount);
  function tick() {
    analyserNode.getByteTimeDomainData(buf);
    let rms = 0;
    for (let i = 0; i < buf.length; i++) { const v = (buf[i] / 128) - 1; rms += v * v; }
    meterFill.style.width = `${Math.min(Math.sqrt(rms / buf.length) * 300, 100)}%`;
    meterRafId = requestAnimationFrame(tick);
  }
  tick();
}
function stopMeter() {
  if (meterRafId) cancelAnimationFrame(meterRafId);
  meterFill.style.width = '0%';
  meterWrap.classList.remove('visible');
}

/* ================================================================== */
/* UI helpers                                                           */
/* ================================================================== */
function setStatus(state, text) {
  dot.className = `dot dot--${state}`;
  statusText.textContent = text;
}

function setRecordingUI(isRecording) {
  btnRecord.classList.toggle('recording', isRecording);
  iconMic.classList.toggle('hidden', isRecording);
  iconStop.classList.toggle('hidden', !isRecording);
  btnLabel.textContent = isRecording ? 'Detener' : 'Grabar';
}

/* ================================================================== */
/* Button handlers                                                      */
/* ================================================================== */
btnRecord.addEventListener('click', () => {
  recording ? stopRecording() : startRecording();
});

btnClear.addEventListener('click', () => {
  models.forEach(m => m.clear());
});

btnCopy.addEventListener('click', async () => {
  const parts = models
    .map((m, i) => {
      const header = i === 0 ? '=== Moonshine ===' : '=== Vosk ===';
      return header + '\n' + m.allText();
    })
    .join('\n\n');
  if (!parts.trim()) return;
  try {
    await navigator.clipboard.writeText(parts);
    const prev = btnCopy.textContent;
    btnCopy.textContent = 'Copiado!';
    setTimeout(() => { btnCopy.textContent = prev; }, 1500);
  } catch { /* ignore */ }
});
