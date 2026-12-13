---
id: speech-to-text-streaming
title: Real-time speech to text (WebSocket stream)
description: The /v1/speech-to-text/stream protocol: start message, audio formats and sample rates, tokens (final and non-final), endpoint detection, finalize, keepalive and ping, errors and close codes, examples.
url: https://docs.bakbak.si/speech-to-text/streaming
---

# Real-time streaming

Send audio as it is spoken and receive the transcript as it forms, with the k1 model.

`wss://hub.getraya.app/v1/speech-to-text/stream` transcribes live audio with the **k1** model, built for voice agents on noisy phone lines. For whole files, send `model=k1` to `/transcribe` (see the [overview](https://docs.bakbak.si/speech-to-text/overview#whole-file-transcription)).

## Connect

- **URL:** `wss://hub.getraya.app/v1/speech-to-text/stream`
- **Authentication:** the `X-API-Key` header, or `?X-API-Key=<key>` in the URL for server-side clients that cannot set headers. Keep the key on your server: never put it in browser or mobile app code.

## The flow

1. Open the WebSocket.
2. Send one JSON **start message** (text frame).
3. Send audio as **binary frames**, plus optional control messages.
4. Read **token messages** as they arrive.
5. Send an **empty text frame** to end. The server answers `finished` and closes.

## Start message

```json
{
  "model": "k1",
  "audio_format": "pcm_s16le",
  "sample_rate": 16000,
  "num_channels": 1,
  "language_hints": ["hi", "en"],
  "language_hints_strict": true,
  "enable_endpoint_detection": true,
  "k1": {"style": "formatted"}
}
```

| Field | Values | Default |
|---|---|---|
| `model` | `k1` | `k1` |
| `audio_format` | `pcm_s16le`, `pcm_f32le`, `mulaw`, `alaw` | `pcm_s16le` |
| `sample_rate` | 8000 to 48000 (Hz) | 16000 |
| `num_channels` | 1 or 2 (two are mixed down) | 1 |
| `language_hints` | language codes: as, bn, en, gu, hi, kn, ml, mr, or, pa, ta, te | any language |
| `language_hints_strict` | `true`: only the hinted languages; `false`: the hints are a preference | `true` with one hint, otherwise `false` |
| `enable_endpoint_detection` | `true`: an `<end>` token marks each end of a turn | `false` |
| `max_endpoint_delay_ms` | 500 to 3000: the longest wait before an end of turn | 2000 |
| `k1` | k1 options, below | |

Send the start message first. Telephone audio can be sent as it is: use `"audio_format": "mulaw"` or `"alaw"` with `"sample_rate": 8000`.

### k1 options

| Key | Values | Default |
|---|---|---|
| `style` | `formatted` (punctuation, digits and amounts like ₹7,000, English words in Latin script), `mixed`, `native`, `auto` | `formatted` |
| `events` | `true`: also send `speech_start`, `utterance` and `turn` messages | `false` |

## What you receive

Token messages carry the transcript:

```json
{
  "tokens": [
    {"text": " नमस्ते", "start_ms": 120, "end_ms": 560, "confidence": 0.97, "is_final": false, "language": "hi"}
  ],
  "final_audio_proc_ms": 0,
  "total_audio_proc_ms": 600
}
```

- **Partial tokens** (`is_final: false`) show the words as they form and may change in the next message.
- **Final tokens** (`is_final: true`) will not change. Append their `text` to build the transcript.
- **`<end>`** is a final token sent at each end of a turn when `enable_endpoint_detection` is on:
  `{"tokens": [{"text": "<end>", "is_final": true}]}`.
- **`<fin>`** is the answer to a `finalize` message.
- **`finished`** is the last message of a normal stream: `{"tokens": [], ..., "finished": true}`. Everything is final.

## Control messages

Send these as JSON text frames at any time after the start message:

| Message | Effect |
|---|---|
| `{"type": "finalize"}` | Everything sent so far becomes final. Answered with a `<fin>` token. |
| `{"type": "keepalive"}` | Keeps a quiet stream open. |
| `{"type": "ping", "id": 1}` | Answered with `{"type": "pong", "id": 1}`. |

## Ending a stream

Send an empty text frame (`""`). The remaining speech is finalised, you receive the last tokens and then `finished`, and the server closes the connection.

## Keepalive

A stream with no message from you for 20 seconds ends with a 408 error. While you have no audio to send (for example, the caller is on hold), send `{"type": "keepalive"}` every few seconds.

## Errors

An error arrives as a message, and then the server closes the connection:

```json
{"tokens": [], "error_code": 402, "error_type": "payment_required", "error_message": "..."}
```

| `error_code` | Meaning | What to do |
|---|---|---|
| 400 | Invalid start message, model or audio format. | Fix the start message. |
| 402 | Your credits ran out. The stream ends once the audio already held for it is used. | Top up and start a new stream. |
| 408 | No message from you for 20 seconds. | Send audio or a keepalive. |
| 429 | Your account is at its STT concurrency limit. | Close a stream or wait for a request to finish, then retry. |
| 503 | No k1 capacity right now. | Retry shortly. |

A wrong API key is refused before the upgrade with HTTP 401.

## Billing and concurrency

- A stream uses k1 and pays your plan's k1 rate per minute of audio, billed per second for the audio it sends. See **Plans and pricing** in the [dashboard](https://bakbak.getraya.app/tts/pricing).
- A stream holds one of your account's STT concurrency slots for its whole life. A whole-file request holds one until it is answered.

## Python example

Streams a 16 kHz, 16-bit, mono WAV file in 20 ms frames and prints the final text and each end of turn. Install with `pip install websockets`.

```python
import asyncio
import json
import wave

import websockets

URL = "wss://hub.getraya.app/v1/speech-to-text/stream"
API_KEY = "<YOUR_API_KEY>"
FRAME_MS = 20

async def main(path):
    async with websockets.connect(URL, additional_headers={"X-API-Key": API_KEY}) as ws:
        await ws.send(json.dumps({
            "model": "k1",
            "audio_format": "pcm_s16le",
            "sample_rate": 16000,
            "num_channels": 1,
            "language_hints": ["hi", "en"],
            "enable_endpoint_detection": True,
            "k1": {"style": "formatted"},
        }))

        async def send_audio():
            with wave.open(path, "rb") as wav:
                frames = wav.getframerate() * FRAME_MS // 1000
                while chunk := wav.readframes(frames):
                    await ws.send(chunk)
                    await asyncio.sleep(FRAME_MS / 1000)  # real-time pace
            await ws.send("")  # end of stream

        sender = asyncio.create_task(send_audio())

        async for raw in ws:
            msg = json.loads(raw)
            if "error_code" in msg:
                raise RuntimeError(f'{msg["error_code"]}: {msg["error_message"]}')
            for token in msg["tokens"]:
                if token["text"] == "<end>":
                    print()  # end of turn
                elif token["is_final"]:
                    print(token["text"], end="", flush=True)
            if msg.get("finished"):
                break

        await sender

asyncio.run(main("audio.wav"))
```

With `websockets` older than 14, use `extra_headers` instead of `additional_headers`.

## JavaScript example

Node.js with the `ws` package (`npm install ws`). It streams a raw 16 kHz, 16-bit, mono PCM file (for example, a WAV file with its 44-byte header removed) in 20 ms frames.

```javascript
import fs from "node:fs";
import WebSocket from "ws";

const URL = "wss://hub.getraya.app/v1/speech-to-text/stream";
const API_KEY = "<YOUR_API_KEY>";
const FRAME_BYTES = 16000 * 2 * 0.02; // 20 ms of 16 kHz 16-bit mono

const ws = new WebSocket(URL, { headers: { "X-API-Key": API_KEY } });

ws.on("open", async () => {
  ws.send(JSON.stringify({
    model: "k1",
    audio_format: "pcm_s16le",
    sample_rate: 16000,
    num_channels: 1,
    language_hints: ["hi", "en"],
    enable_endpoint_detection: true,
    k1: { style: "formatted" },
  }));

  const pcm = fs.readFileSync("audio.pcm");
  for (let i = 0; i < pcm.length; i += FRAME_BYTES) {
    ws.send(pcm.subarray(i, i + FRAME_BYTES));
    await new Promise((resolve) => setTimeout(resolve, 20)); // real-time pace
  }
  ws.send(""); // end of stream
});

ws.on("message", (raw) => {
  const msg = JSON.parse(raw.toString());
  if (msg.error_code) {
    console.error(`${msg.error_code}: ${msg.error_message}`);
    return;
  }
  for (const token of msg.tokens) {
    if (token.text === "<end>") console.log();
    else if (token.is_final) process.stdout.write(token.text);
  }
  if (msg.finished) ws.close();
});
```
