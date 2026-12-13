import { type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  AudioInputError,
  checkAudio,
  fetchAudio,
  parseAudioUrl,
  sniffAudio,
} from '../../src/audio/input.js';

const bytes = (...values: (number | string)[]): Uint8Array =>
  Buffer.concat(
    values.map((v) => (typeof v === 'string' ? Buffer.from(v, 'latin1') : Buffer.from([v]))),
  );

describe('sniffAudio', () => {
  it('tells WAV and MP3 apart as the API does', () => {
    expect(sniffAudio(bytes('RIFF', '\0\0\0\0', 'WAVE'))).toBe('wav');
    expect(sniffAudio(bytes('ID3', 3, 0))).toBe('mp3');
    expect(sniffAudio(bytes(0xff, 0xfb, 0x90, 0xc4))).toBe('mp3'); // MPEG-1 Layer III
    expect(sniffAudio(bytes(0xff, 0xf3, 0x90, 0xc4))).toBe('mp3'); // MPEG-2 Layer III
    expect(sniffAudio(bytes(0xff, 0xf1, 0x50, 0x80))).toBeUndefined(); // AAC (ADTS)
    expect(sniffAudio(bytes(0xff, 0xeb, 0x90, 0xc4))).toBeUndefined(); // reserved version
    expect(sniffAudio(bytes('RIFF', '\0\0\0\0', 'AVI '))).toBeUndefined();
    expect(sniffAudio(new Uint8Array(0))).toBeUndefined();
  });
});

describe('checkAudio', () => {
  it('names formats k1 does not take', () => {
    const refuse = (data: Uint8Array) => {
      try {
        checkAudio(data, 'The file', 1000);
      } catch (error) {
        expect(error).toBeInstanceOf(AudioInputError);
        return error as AudioInputError;
      }
      throw new Error('accepted');
    };
    expect(refuse(bytes('fLaC', 0, 0, 0)).message).toMatch(/^The file is FLAC, not a WAV or MP3/);
    expect(refuse(bytes(0x1a, 0x45, 0xdf, 0xa3)).message).toMatch(/WebM/);
    expect(refuse(bytes(0xff, 0xf1, 0x50, 0x80)).message).toMatch(/AAC/);
    expect(refuse(bytes('hello')).message).toBe(
      'The file is not a WAV or MP3 file. Speech to text takes WAV or MP3 only.',
    );
    expect(refuse(bytes('hello')).reason).toBe('format');
    expect(refuse(new Uint8Array(1001)).reason).toBe('size');
    expect(refuse(new Uint8Array(0)).message).toBe('The file is empty.');
  });
});

describe('parseAudioUrl', () => {
  it('takes http and https links without credentials, and drops the fragment', () => {
    expect(parseAudioUrl(' https://example.com/a.wav#t=1 ').href).toBe('https://example.com/a.wav');
    expect(() => parseAudioUrl('file:///etc/passwd')).toThrow(/Only http and https/);
    expect(() => parseAudioUrl('https://user:pw@example.com/a.wav')).toThrow(
      /user name or password/,
    );
    expect(() => parseAudioUrl('example.com/a.wav')).toThrow(/is not a link/);
  });
});

describe('fetchAudio', () => {
  let server: Server;
  let port: number;
  let hits = 0;

  beforeAll(async () => {
    server = createServer((req, res) => {
      hits++;
      if (req.url === '/loop') res.writeHead(302, { Location: '/loop' }).end();
      else if (req.url === '/to-metadata')
        res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' }).end();
      else if (req.url === '/slow') res.writeHead(200, { 'Content-Length': '10' }).write('RIFF');
      else res.writeHead(200).end('RIFF....WAVE');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const options = { maxBytes: 1024 };

  it('refuses loopback, private and metadata addresses, by literal or by name', async () => {
    const before = hits;
    for (const link of [
      `http://127.0.0.1:${port}/a.wav`,
      `http://localhost:${port}/a.wav`,
      'http://[::1]/a.wav',
      'http://10.0.0.1/a.wav',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::ffff:127.0.0.1]/a.wav',
    ]) {
      await expect(fetchAudio(parseAudioUrl(link), options), link).rejects.toThrow(
        /is not a public address/,
      );
    }
    expect(hits).toBe(before); // nothing reached the server
  });

  it('checks every redirect, and stops after five', async () => {
    const allow = { ...options, allowPrivate: true };
    await expect(fetchAudio(parseAudioUrl(`http://127.0.0.1:${port}/loop`), allow)).rejects.toThrow(
      /redirected more than 5 times/,
    );
    // With private addresses allowed only for the first hop's test server, a
    // redirect to the metadata address is still refused when not allowed.
    await expect(
      fetchAudio(parseAudioUrl(`http://127.0.0.1:${port}/to-metadata`), options),
    ).rejects.toThrow(/is not a public address/);
  });

  it('reads a body, and gives up on a stalled one', async () => {
    const allow = { ...options, allowPrivate: true };
    const data = await fetchAudio(parseAudioUrl(`http://127.0.0.1:${port}/a.wav`), allow);
    expect(Buffer.from(data).toString()).toBe('RIFF....WAVE');
    await expect(
      fetchAudio(parseAudioUrl(`http://127.0.0.1:${port}/slow`), { ...allow, idleMs: 200 }),
    ).rejects.toThrow(AudioInputError);
    await expect(
      fetchAudio(parseAudioUrl(`http://127.0.0.1:${port}/slow`), { ...allow, timeoutMs: 300 }),
    ).rejects.toThrow(/took more than 0.3 s/);
  });

  it('passes on a cancellation as it is', async () => {
    const controller = new AbortController();
    const reason = new Error('cancelled by the client');
    setTimeout(() => {
      controller.abort(reason);
    }, 100);
    await expect(
      fetchAudio(parseAudioUrl(`http://127.0.0.1:${port}/slow`), {
        ...options,
        allowPrivate: true,
        signal: controller.signal,
      }),
    ).rejects.toBe(reason);
  });
});
