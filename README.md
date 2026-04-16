# ASR Comparator — Moonshine vs Vosk

Web app para transcripción de voz en tiempo real que ejecuta múltiples modelos ASR en paralelo y compara su salida y latencia lado a lado.

![stack](https://img.shields.io/badge/backend-FastAPI-009688?style=flat-square)
![stack](https://img.shields.io/badge/asr-Moonshine%20v2-6c63ff?style=flat-square)
![stack](https://img.shields.io/badge/asr-Vosk-e05252?style=flat-square)

## Características

- Captura de micrófono en tiempo real mediante AudioWorklet (PCM Float32)
- Transcripción simultánea con **Moonshine ASR** y **Vosk**
- Streaming bidireccional por WebSocket (un endpoint por modelo)
- Latencia individual por burbuja de chat y promedio por modelo
- Layout responsive de dos columnas

## Arquitectura

```
Browser (AudioWorklet)
    │
    ├── /ws/moonshine ──► Moonshine Voice (es) ──► partial / final
    └── /ws/vosk      ──► Vosk KaldiRecognizer ──► partial / final
```

El audio se captura como Float32 a la frecuencia nativa del navegador (44 100 / 48 000 Hz) y se resamlea a 16 kHz en el backend para Vosk. Moonshine gestiona el resampleo internamente.

## Requisitos

- Python 3.10+
- pip

## Instalación

### 1. Clonar el repositorio

```bash
git clone https://github.com/MrDyslexia/asr-comparator.git
cd asr-comparator
```

### 2. Instalar dependencias Python

```bash
pip install -r requirements.txt
```

### 3. Descargar el modelo Moonshine (español)

Se descarga automáticamente la primera vez que arranca el servidor gracias a `moonshine_voice.get_model_for_language("es")`. El modelo queda cacheado en `~/.cache/moonshine_voice/`.

Si prefieres descargarlo manualmente:

```bash
python3 -m moonshine_voice.download --language es
```

Salida esperada:
```
Model arch: 1
Downloaded model path: ~/.cache/moonshine_voice/.../base-es/quantized/base-es
```

### 4. Descargar el modelo Vosk (español, ~289 MB)

```bash
wget https://alphacephei.com/vosk/models/vosk-model-es-0.42.zip
unzip vosk-model-es-0.42.zip
```

La carpeta `vosk-model-es-0.42/` debe quedar **en el mismo directorio que `main.py`**. También puedes indicar una ruta personalizada con la variable de entorno:

```bash
export VOSK_MODEL_PATH=/ruta/a/tu/modelo/vosk
```

### 5. Arrancar el servidor

```bash
python3 main.py
```

Abre `http://localhost:3000` en el navegador.

## Estructura del proyecto

```
asr-comparator/
├── main.py              # Backend FastAPI — endpoints WS por modelo
├── requirements.txt
├── static/
│   ├── index.html       # Layout dos paneles
│   ├── app.js           # ModelUI class, AudioWorklet, lógica de burbujas
│   └── style.css        # Tema oscuro, grid responsivo
└── README.md
```

## Agregar un nuevo modelo

1. **Backend**: añadir un nuevo `@app.websocket("/ws/nuevo-modelo")` en `main.py` siguiendo el mismo patrón que Moonshine o Vosk (recibir bytes Float32, enviar JSON `{type, text}`).

2. **Frontend**: añadir una entrada al array `models` en `app.js`:
   ```js
   new ModelUI({ wsPath: '/ws/nuevo-modelo', boxId: 'box-nuevo', avgId: 'avg-nuevo', dotId: 'dot-nuevo' })
   ```
   y su panel correspondiente en `index.html`.

## Licencia

- **Moonshine Voice**: [Moonshine Community License](https://www.moonshine.ai/license) (no comercial)
- **Vosk / vosk-model-es-0.42**: Apache 2.0
- **Este proyecto**: MIT
