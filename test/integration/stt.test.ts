/** speech_to_text in local mode, against the mock API's k1 `/transcribe`. */

import { type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { open, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { fetchAudio } from '../../src/audio/input.js';
import { type LocalHarness, connectLocal, textOf } from '../helpers/localServer.js';
import { type MockApi, TRANSCRIPT_TEXT, startMockApi, wavHeader } from '../helpers/mockApi.js';

let api: MockApi;
let h: LocalHarness;
/** A web server for audio_url, on loopback (reached through `allowPrivate`). */
let files: Server;
let filesBase: string;
const served = new Map<
  string,
  { status?: number; headers?: Record<string, string>; body?: Buffer }
>();

/** Two seconds of 16 kHz 16-bit mono WAV. */
const WAV = (() => {
  const pcm = Buffer.alloc(2 * 16000 * 2);
  return Buffer.concat([wavHeader(pcm.byteLength, 16000), pcm]);
})();

beforeAll(async () => {
  api = await startMockApi();
  files = createServer((req, res) => {
    const entry = served.get(req.url ?? '');
    if (!entry) {
      res.writeHead(404).end('not found');
      return;
    }
    res.writeHead(entry.status ?? 200, entry.headers ?? { 'Content-Type': 'audio/wav' });
    res.end(entry.body);
  });
  await new Promise<void>((resolve) => files.listen(0, '127.0.0.1', resolve));
  filesBase = `http://127.0.0.1:${(files.address() as AddressInfo).port}`;
});
afterAll(async () => {
  files.closeAllConnections();
  await new Promise((resolve) => files.close(resolve));
  await api.close();
});
beforeEach(async () => {
  api.requests.length = 0;
  api.intercept = undefined;
  api.delayMs = 0;
  served.clear();
  h = await connectLocal(api.baseURL, {
    fetchAudio: (url, options) => fetchAudio(url, { ...options, allowPrivate: true }),
  });
});
afterEach(async () => {
  await h.close();
});

type ToolResult = Awaited<ReturnType<LocalHarness['client']['callTool']>>;

function stt(args: Record<string, unknown>): Promise<ToolResult> {
  return h.client.callTool({ name: 'speech_to_text', arguments: args });
}

function structured(result: ToolResult): Record<string, unknown> {
  expect(result.isError, textOf(result)).toBeFalsy();
  return result.structuredContent as Record<string, unknown>;
}

function errorOf(result: ToolResult): { message: string; next_step: string; status?: number } {
  expect(result.isError).toBe(true);
  const blocks = result.content as { text: string }[];
  return (JSON.parse(blocks[1]?.text ?? '{}') as { error: never }).error;
}

const transcribeCalls = () => api.requests.filter((r) => r.path === '/transcribe');

async function saveWav(name = 'call.wav', data: Buffer = WAV): Promise<string> {
  const file = path.join(h.outputDir, name);
  await writeFile(file, data);
  return file;
}

describe('discovery', () => {
  it('lists speech_to_text as read-only but not idempotent, with file_path and audio_url', async () => {
    const { tools } = await h.client.listTools();
    const tool = tools.find((t) => t.name === 'speech_to_text')!;
    expect(tool.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    });
    expect(Object.keys(tool.inputSchema.properties ?? {}).sort()).toEqual([
      'audio_url',
      'file_path',
      'language',
      'style',
      'timestamps',
    ]);
    expect(tool.description).toMatch(/credits/);
    expect(tool.description).toMatch(/WAV or MP3/);
    expect(h.client.getInstructions()).toMatch(/speech_to_text/);
  });
});

describe('speech_to_text: files', () => {
  it('sends a WAV to /transcribe with model k1 under a generic name, and returns the transcript', async () => {
    const file = await saveWav('meeting with dr sharma.wav');
    const result = await stt({ file_path: file, language: 'hi' });
    const out = structured(result);
    expect(out).toEqual({
      transcript: `${TRANSCRIPT_TEXT} ${TRANSCRIPT_TEXT}`,
      language: 'hi',
      duration_seconds: 2,
      model: 'k1',
      source: file,
      request_id: expect.stringMatching(/^req_stt_\d+$/) as string,
    });

    const [request] = transcribeCalls();
    expect(request?.body).toEqual({ model: 'k1', language: 'hi' });
    // The caller's file name never reaches the service.
    expect(request?.file).toMatchObject({ name: 'audio.wav', contentType: 'audio/wav' });
    expect(request?.file?.data.equals(WAV)).toBe(true);

    // The transcript is in the first block only; the JSON block leaves it out.
    const blocks = result.content as { text: string }[];
    expect(blocks[0]?.text).toContain(TRANSCRIPT_TEXT);
    expect(blocks[0]?.text).toContain(file);
    expect(blocks[1]?.text).not.toContain(TRANSCRIPT_TEXT);
    expect(JSON.parse(blocks[1]?.text ?? '{}')).toMatchObject({ model: 'k1', language: 'hi' });
  });

  it('resolves a relative path against the output directory, and sends style', async () => {
    await saveWav('relative.wav');
    const out = structured(await stt({ file_path: 'relative.wav', style: 'native' }));
    expect(out.source).toBe(path.join(h.outputDir, 'relative.wav'));
    expect(transcribeCalls()[0]?.body).toEqual({ model: 'k1', style: 'native' });
  });

  it('returns segments only when timestamps is set', async () => {
    const file = await saveWav();
    expect(structured(await stt({ file_path: file })).segments).toBeUndefined();
    const out = structured(await stt({ file_path: file, timestamps: true }));
    expect(out.segments).toEqual([
      { start_ms: 0, end_ms: 1000, text: TRANSCRIPT_TEXT, language: 'hi' },
      { start_ms: 1000, end_ms: 2000, text: TRANSCRIPT_TEXT, language: 'hi' },
    ]);
  });

  it('transcribes what text_to_speech saved', async () => {
    const tts = structured(
      await h.client.callTool({
        name: 'text_to_speech',
        arguments: { text: 'नमस्ते दुनिया', language: 'hi' },
      }),
    );
    const out = structured(await stt({ file_path: tts.file_path }));
    expect(out.transcript).toContain(TRANSCRIPT_TEXT);
    expect(transcribeCalls()[0]?.file?.name).toBe('audio.wav');
  });

  it('takes MP3 too', async () => {
    const id3 = Buffer.concat([Buffer.from('ID3'), Buffer.from([3, 0, 0, 0, 0, 0, 0])]);
    const frame = Buffer.alloc(417);
    frame.set([0xff, 0xfb, 0x90, 0xc4]);
    const file = await saveWav('voice.mp3', Buffer.concat([id3, frame]));
    structured(await stt({ file_path: file }));
    expect(transcribeCalls()[0]?.file).toMatchObject({
      name: 'audio.mp3',
      contentType: 'audio/mpeg',
    });
  });
});

describe('speech_to_text: refusals before any credits are spent', () => {
  it('refuses other formats, naming them, with a conversion hint', async () => {
    const file = await saveWav('voice.ogg', Buffer.from('OggS\0\x02rest of an ogg file'));
    const error = errorOf(await stt({ file_path: file }));
    expect(error.message).toMatch(/Ogg, not a WAV or MP3 file/);
    expect(error.next_step).toMatch(/ffmpeg/);
    const m4a = await saveWav('voice.m4a', Buffer.from('\0\0\0\x20ftypM4A \0\0\0\0'));
    expect(errorOf(await stt({ file_path: m4a })).message).toMatch(/MP4\/M4A/);
    expect(transcribeCalls()).toHaveLength(0);
  });

  it('refuses files over 32 MB without reading them', async () => {
    const file = path.join(h.outputDir, 'huge.wav');
    const handle = await open(file, 'w');
    await handle.truncate(32 * 1024 * 1024 + 1); // sparse: nothing is written
    await handle.close();
    const error = errorOf(await stt({ file_path: file }));
    expect(error.message).toMatch(/over the 32\.0 MB limit/);
    expect(error.next_step).toMatch(/Split/);
    expect(transcribeCalls()).toHaveLength(0);
  });

  it('explains a missing file, a directory and an empty file', async () => {
    expect(errorOf(await stt({ file_path: '/nonexistent/x.wav' })).message).toBe(
      'There is no file at /nonexistent/x.wav.',
    );
    expect(errorOf(await stt({ file_path: h.outputDir })).message).toMatch(/is a directory/);
    const empty = await saveWav('empty.wav', Buffer.alloc(0));
    expect(errorOf(await stt({ file_path: empty })).message).toMatch(/is empty/);
    expect(transcribeCalls()).toHaveLength(0);
  });

  it('asks for exactly one of file_path and audio_url', async () => {
    expect(errorOf(await stt({})).message).toBe('No audio was given.');
    const file = await saveWav();
    expect(errorOf(await stt({ file_path: file, audio_url: `${filesBase}/a.wav` })).message).toBe(
      'Both file_path and audio_url were given.',
    );
    expect(transcribeCalls()).toHaveLength(0);
  });

  it('refuses unknown arguments', async () => {
    const result = await stt({ file_path: 'x.wav', model: 'standard' });
    expect(result.isError).toBe(true);
    expect(transcribeCalls()).toHaveLength(0);
  });

  it('needs an API key', async () => {
    const keyless = await connectLocal(api.baseURL, { apiKey: undefined });
    try {
      const result = await keyless.client.callTool({
        name: 'speech_to_text',
        arguments: { file_path: '/x.wav' },
      });
      expect(textOf(result)).toMatch(/No Bakbak API key/);
    } finally {
      await keyless.close();
    }
  });
});

describe('speech_to_text: links', () => {
  it('fetches audio_url, following redirects', async () => {
    served.set('/old.wav', { status: 302, headers: { Location: '/files/new.wav' } });
    served.set('/files/new.wav', { body: WAV });
    const link = `${filesBase}/old.wav#t=3`;
    const out = structured(await stt({ audio_url: link, language: 'en' }));
    expect(out).toMatchObject({ source: link, language: 'en', duration_seconds: 2 });
    expect(transcribeCalls()[0]?.file?.data.equals(WAV)).toBe(true);
  });

  it('explains links that fail or are not audio, without calling the API', async () => {
    expect(errorOf(await stt({ audio_url: `${filesBase}/missing.wav` })).message).toMatch(
      /answered HTTP 404 .*\(not found\)/,
    );
    served.set('/page', {
      headers: { 'Content-Type': 'text/html' },
      body: Buffer.from('<!DOCTYPE html><html><body>Download</body></html>'),
    });
    const page = errorOf(await stt({ audio_url: `${filesBase}/page` }));
    expect(page.message).toMatch(/an HTML page, not a WAV or MP3 file/);
    expect(errorOf(await stt({ audio_url: 'ftp://example.com/a.wav' })).message).toMatch(
      /Only http and https/,
    );
    expect(errorOf(await stt({ audio_url: 'not a link' })).message).toMatch(/is not a link/);
    expect(transcribeCalls()).toHaveLength(0);
  });

  it('refuses a declared or streamed body over 32 MB', async () => {
    served.set('/big.wav', {
      headers: { 'Content-Type': 'audio/wav', 'Content-Length': String(40 * 1024 * 1024) },
    });
    const declared = errorOf(await stt({ audio_url: `${filesBase}/big.wav` }));
    expect(declared.message).toMatch(/40\.0 MB, over the 32\.0 MB limit/);
    served.set('/chunked.wav', {
      headers: { 'Content-Type': 'audio/wav', 'Transfer-Encoding': 'chunked' },
      body: Buffer.alloc(32 * 1024 * 1024 + 10),
    });
    const streamed = errorOf(await stt({ audio_url: `${filesBase}/chunked.wav` }));
    expect(streamed.message).toMatch(/over the 32\.0 MB limit/);
    expect(transcribeCalls()).toHaveLength(0);
  });
});

describe('speech_to_text: API errors', () => {
  it('gives transcription advice for a 422', async () => {
    const file = await saveWav();
    const error = errorOf(await stt({ file_path: file, language: 'xx' }));
    expect(error).toMatchObject({ status: 422, message: 'Unsupported language: xx' });
    expect(error.next_step).toMatch(/as, bn, en, gu, hi, kn, ml, mr, or, pa, ta, te/);
  });

  it('reports out of credits with the dashboard', async () => {
    api.intercept = (r) =>
      r.path === '/transcribe'
        ? { status: 402, json: { detail: 'Insufficient credits' } }
        : undefined;
    const file = await saveWav();
    const error = errorOf(await stt({ file_path: file }));
    expect(error).toMatchObject({ status: 402 });
    expect(error.next_step).toMatch(/bakbak\.getraya\.app/);
  });

  it('explains the concurrency limit on a 429', async () => {
    api.intercept = (r) =>
      r.path === '/transcribe'
        ? {
            status: 429,
            json: { detail: 'Too many concurrent requests' },
            headers: { 'Retry-After': '0' },
          }
        : undefined;
    const file = await saveWav();
    const error = errorOf(await stt({ file_path: file }));
    expect(error.status).toBe(429);
    expect(error.next_step).toMatch(/speech to text slots/);
  });
});
