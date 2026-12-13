---
id: speech-to-text
title: Speech to text (k1): overview and whole files
description: Bakbak STT with the k1 model: languages, output styles, POST /transcribe with model=k1 (fields, response with language, duration_ms and segments), billing and concurrency.
url: https://docs.bakbak.si/speech-to-text/overview
---

# Bakbak Speech-to-Text (STT) API

Transcribe speech with the k1 model, in real time or from whole files.

**Bakbak STT** transcribes speech with the **k1** model, built for voice agents on noisy phone lines. You can use it in two ways:
- **Real time:** `wss://hub.getraya.app/v1/speech-to-text/stream`. Send audio as it is spoken and get the transcript as it forms. See [Real-time streaming](https://docs.bakbak.si/speech-to-text/streaming).
- **Whole files:** `POST https://hub.getraya.app/transcribe` with `model=k1`, for `multipart/form-data`.

> **Note:** Looking for the `standard` model or the `/transcribe` WebSocket? They are in [Speech to Text (Legacy)](https://docs.bakbak.si/speech-to-text-legacy/overview). `standard` will be deprecated soon, and k1 will be the only speech-to-text model.

## What k1 gives you

| | |
|---|---|
| Output | Formatted: punctuation, digits and amounts like ₹7,000, English words in Latin script |
| Languages | as, bn, en, gu, hi, kn, ml, mr, or, pa, ta, te |
| Real time (`/v1/speech-to-text/stream`) | Yes |
| Whole file (`/transcribe`) | Yes, with `model=k1` |
| Price, per minute of audio | Your plan's k1 rate |

k1 takes a `style` field: `formatted` (default), `mixed`, `native` or `auto`.

## Base URL

HTTPS base URL:
```
https://hub.getraya.app
```

Real-time stream:
```
wss://hub.getraya.app/v1/speech-to-text/stream
```

## Interactive API Reference

- WSS `wss://hub.getraya.app/v1/speech-to-text/stream`: the real-time stream, in the [API Reference](https://docs.bakbak.si/api-reference/speech-to-text/real-time-stream). See [Real-time streaming](https://docs.bakbak.si/speech-to-text/streaming) for runnable examples.
- HTTPS `POST /transcribe`: whole files, in the [API Reference](https://docs.bakbak.si/api-reference/speech-to-text/transcribe).

## Authentication

Include your API key in the `X-API-Key` header:

```bash
-H "X-API-Key: <YOUR_API_KEY>"
```

## Whole-file transcription

Send the audio file with `model=k1`:

```bash
curl --location 'https://hub.getraya.app/transcribe' \
  -H 'X-API-Key: <YOUR_API_KEY>' \
  --form 'file=@"/path/to/audio.wav"' \
  --form 'model="k1"' \
  --form 'language="hi"'
```

| Field | Required | Values |
|---|---|---|
| `file` | yes | The audio file |
| `model` | yes | `k1`. Without it the request goes to the legacy `standard` model. |
| `language` | no | A [language code](#language-codes) |
| `style` | no | `formatted` (default), `mixed`, `native` or `auto` |

## Language Codes

Use one of the following language codes in the `language` field (whole files) or in `language_hints` (real time). Any other language is a 422.

```text
as, bn, en, gu, hi, kn, ml, mr, or, pa, ta, te
```

## Response Format

A whole-file request returns the transcript, the main `language`, `duration_ms` and `segments`, one per utterance:

```json
{
  "transcript": "....",
  "status": "success",
  "language": "hi",
  "duration_ms": 8120,
  "segments": [
    {"start_ms": 0, "end_ms": 8120, "text": "....", "language": "hi"}
  ]
}
```

An unknown `model` is a 400 (`Unknown model "x". Available models: k1, standard`). The real-time stream sends tokens instead: see [What you receive](https://docs.bakbak.si/speech-to-text/streaming#what-you-receive).

## Billing and concurrency

STT is priced per minute of audio and billed per second: each request is rounded up to the next whole second. k1 costs your plan's k1 rate. See **Plans and pricing** in the [dashboard](https://bakbak.getraya.app/tts/pricing).

Prices exclude GST. Each transcription holds one of your account's STT concurrency slots: a whole-file request until it is answered, a real-time stream for its whole life.

## Next Steps

- [Getting Started](https://docs.bakbak.si/get-started/stt-quickstart)
- [Real-time streaming](https://docs.bakbak.si/speech-to-text/streaming)
- [API Reference](https://docs.bakbak.si/api-reference/speech-to-text/transcribe)
