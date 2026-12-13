/**
 * Audio for speech_to_text: a file on this machine (local mode), a link (both
 * modes), or one of this server's own download links (hosted mode, read from
 * disk). Every source is checked before any credits are spent: k1 takes a
 * whole WAV or MP3 file of at most 32 MiB, so anything else is refused here
 * with a message that says how to fix it.
 *
 * Links are fetched like client metadata documents (`src/http/oauth/cimd.ts`):
 * the host is resolved here and every address must be publicly routable, and
 * the connection goes to the vetted address, so a link cannot reach this
 * machine or its private network. Each redirect is checked the same way.
 */

import { lookup as dnsLookup } from 'node:dns/promises';
import { open } from 'node:fs/promises';
import { type IncomingMessage, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { LookupFunction } from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';

import { isPublicAddress } from '../http/ip.js';
import { PACKAGE_NAME, VERSION } from '../version.js';

/** A problem with the audio the caller pointed at; the message says what to change. */
export class AudioInputError extends Error {
  override readonly name = 'AudioInputError';
  /** `format`: not WAV or MP3; `size`: over the limit; `source`: could not be read or fetched. */
  readonly reason: 'format' | 'size' | 'source';

  constructor(message: string, reason: 'format' | 'size' | 'source' = 'source') {
    super(message);
    this.reason = reason;
  }
}

export type AudioKind = 'wav' | 'mp3';

const MB = 1024 * 1024;
const mb = (bytes: number): string => `${(bytes / MB).toFixed(1)} MB`;

function ascii(bytes: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...bytes.subarray(start, end));
}

/**
 * The container, by its first bytes, as the API tells them apart: `RIFF…WAVE`
 * is WAV; an ID3 tag or an MPEG audio frame header is MP3.
 */
export function sniffAudio(bytes: Uint8Array): AudioKind | undefined {
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WAVE') {
    return 'wav';
  }
  if (bytes.length >= 3 && ascii(bytes, 0, 3) === 'ID3') return 'mp3';
  const [b0 = 0, b1 = 0] = bytes;
  // Frame sync (11 bits), a known MPEG version and a known layer.
  if (bytes.length >= 4 && b0 === 0xff && (b1 & 0xe0) === 0xe0 && (b1 & 0x18) !== 0x08) {
    if ((b1 & 0x06) !== 0) return 'mp3';
  }
  return undefined;
}

/** A name for a format k1 does not take, to make the refusal concrete. */
function otherFormat(bytes: Uint8Array): string | undefined {
  if (bytes.length >= 12 && ascii(bytes, 4, 8) === 'ftyp') return 'MP4/M4A';
  if (bytes.length >= 4 && ascii(bytes, 0, 4) === 'OggS') return 'Ogg';
  if (bytes.length >= 4 && ascii(bytes, 0, 4) === 'fLaC') return 'FLAC';
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf) {
    return 'WebM/Matroska';
  }
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF') return `RIFF ${ascii(bytes, 8, 12)}`;
  if (bytes.length >= 4 && ascii(bytes, 0, 4) === 'RF64') return 'RF64 (WAV over 4 GB)';
  if (bytes.length >= 2 && bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xf6) === 0xf0)
    return 'AAC (ADTS)';
  const head = ascii(bytes, 0, Math.min(bytes.length, 64)).trimStart().toLowerCase();
  if (head.startsWith('<!doctype html') || head.startsWith('<html')) return 'an HTML page';
  return undefined;
}

/** Checks that `bytes` is a WAV or MP3 file k1 can take; returns its kind. */
export function checkAudio(bytes: Uint8Array, where: string, maxBytes: number): AudioKind {
  if (bytes.length === 0) throw new AudioInputError(`${where} is empty.`);
  if (bytes.length > maxBytes) {
    throw new AudioInputError(
      `${where} is ${mb(bytes.length)}, over the ${mb(maxBytes)} limit for one transcription.`,
      'size',
    );
  }
  const kind = sniffAudio(bytes);
  if (kind) return kind;
  const other = otherFormat(bytes);
  throw new AudioInputError(
    `${where} is ${other ? `${other}, not` : 'not'} a WAV or MP3 file. Speech to text takes WAV or MP3 only.`,
    'format',
  );
}

/** A file name for the upload: generic, so no part of the caller's path reaches the service. */
export function uploadName(kind: AudioKind): string {
  return `audio.${kind}`;
}

/**
 * Reads a local file to transcribe: an absolute path, `~/…`, or a path
 * relative to `baseDir` (the output directory, where text_to_speech saves).
 */
export async function readAudioFile(
  filePath: string,
  baseDir: string,
  maxBytes: number,
  home: string = homedir(),
): Promise<{ data: Uint8Array; kind: AudioKind; path: string }> {
  const value = filePath.trim();
  const expanded =
    value === '~' ? home : value.startsWith('~/') ? path.join(home, value.slice(2)) : value;
  const resolved = path.resolve(baseDir, expanded);
  let handle;
  try {
    handle = await open(resolved, 'r');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new AudioInputError(
      code === 'ENOENT' || code === 'ENOTDIR'
        ? `There is no file at ${resolved}.`
        : code === 'EACCES' || code === 'EPERM'
          ? `${resolved} cannot be read (permission denied).`
          : `${resolved} cannot be opened (${code ?? 'error'}).`,
    );
  }
  try {
    // Checked on the open file, so what is read is what was checked.
    const info = await handle.stat();
    if (info.isDirectory()) throw new AudioInputError(`${resolved} is a directory, not a file.`);
    if (!info.isFile()) throw new AudioInputError(`${resolved} is not a regular file.`);
    if (info.size > maxBytes) {
      throw new AudioInputError(
        `${resolved} is ${mb(info.size)}, over the ${mb(maxBytes)} limit for one transcription.`,
        'size',
      );
    }
    const data = await handle.readFile();
    return { data, kind: checkAudio(data, resolved, maxBytes), path: resolved };
  } finally {
    await handle.close();
  }
}

export interface FetchAudioOptions {
  maxBytes: number;
  signal?: AbortSignal | undefined;
  /** The whole download, redirects included. Default 60 s. */
  timeoutMs?: number | undefined;
  /** Most time without a byte from the server. Default 15 s. */
  idleMs?: number | undefined;
  /** Tests only: allow loopback and private addresses. */
  allowPrivate?: boolean | undefined;
}

/** Fetches audio from a link; a function so tests can substitute one. */
export type AudioFetcher = (url: URL, options: FetchAudioOptions) => Promise<Uint8Array>;

const MAX_REDIRECTS = 5;

/** Parses and checks a caller's link: http or https, with no user name or password. */
export function parseAudioUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new AudioInputError(`"${value}" is not a link (expected https://…).`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new AudioInputError(`Only http and https links can be fetched, not ${url.protocol}.`);
  }
  if (url.username !== '' || url.password !== '') {
    throw new AudioInputError('Links with a user name or password are not fetched.');
  }
  url.hash = '';
  return url;
}

/** A DNS lookup that refuses unless every address is public, and pins the connection to it. */
function publicOnlyLookup(allowPrivate: boolean): LookupFunction {
  return (hostname, options, callback) => {
    dnsLookup(hostname, { all: true, order: 'verbatim' })
      .then((addresses) => {
        const usable = allowPrivate
          ? addresses
          : addresses.filter((a) => isPublicAddress(a.address));
        const [first] = usable;
        if (!first || usable.length !== addresses.length) {
          throw new AudioInputError(
            `${hostname} is not a public address, so this server does not fetch it.`,
          );
        }
        if (options.all) callback(null, usable);
        else callback(null, first.address, first.family);
      })
      .catch((error: unknown) => {
        callback(error as NodeJS.ErrnoException, '', 0);
      });
  };
}

function hostIsPrivateLiteral(url: URL): boolean {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  return /^[\d.]+$|:/.test(host) && !isPublicAddress(host);
}

interface Hop {
  response: IncomingMessage;
  done: () => void;
}

/** One request; resolves with the response head, rejects on refusal or timeout. */
function requestOnce(url: URL, options: FetchAudioOptions, deadline: AbortSignal): Promise<Hop> {
  return new Promise((resolve, reject) => {
    if (!options.allowPrivate && hostIsPrivateLiteral(url)) {
      reject(
        new AudioInputError(
          `${url.hostname} is not a public address, so this server does not fetch it.`,
        ),
      );
      return;
    }
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = send(url, {
      method: 'GET',
      headers: {
        Accept: 'audio/wav, audio/mpeg, audio/*;q=0.9, */*;q=0.5',
        'User-Agent': `${PACKAGE_NAME}/${VERSION}`,
      },
      lookup: publicOnlyLookup(options.allowPrivate ?? false),
      agent: false,
      signal: deadline,
      timeout: options.idleMs ?? 15_000,
    });
    req.on('timeout', () => {
      req.destroy(new AudioInputError(`${url.host} stopped answering.`));
    });
    req.on('error', reject);
    req.on('response', (response) => {
      resolve({
        response,
        done: () => {
          response.resume();
          req.destroy();
        },
      });
    });
    req.end();
  });
}

/**
 * The production fetcher: public addresses only, at most five redirects, the
 * body read up to `maxBytes` (a larger `Content-Length` is refused at once).
 */
export const fetchAudio: AudioFetcher = async (start, options) => {
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 60_000);
  const deadline = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  let url = start;
  try {
    for (let hop = 0; ; hop++) {
      const { response, done } = await requestOnce(url, options, deadline);
      const status = response.statusCode ?? 0;
      const location = response.headers.location;
      if (status >= 300 && status < 400 && location !== undefined) {
        done();
        if (hop >= MAX_REDIRECTS) {
          throw new AudioInputError(`The link redirected more than ${MAX_REDIRECTS} times.`);
        }
        url = parseAudioUrl(new URL(location, url).href);
        continue;
      }
      if (status !== 200) {
        done();
        throw new AudioInputError(
          `${url.host} answered HTTP ${status} for the link${status === 401 || status === 403 ? ' (it may need a login, or have expired)' : status === 404 ? ' (not found)' : ''}.`,
        );
      }
      const declared = Number(response.headers['content-length']);
      if (Number.isFinite(declared) && declared > options.maxBytes) {
        done();
        throw new AudioInputError(
          `The linked file is ${mb(declared)}, over the ${mb(options.maxBytes)} limit for one transcription.`,
          'size',
        );
      }
      return await readBody(response, options.maxBytes, done);
    }
  } catch (error) {
    if (options.signal?.aborted) throw options.signal.reason;
    if (timeout.aborted) {
      throw new AudioInputError(
        `The link took more than ${(options.timeoutMs ?? 60_000) / 1000} s to download.`,
      );
    }
    if (error instanceof AudioInputError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    throw new AudioInputError(
      code === 'ENOTFOUND' || code === 'EAI_AGAIN'
        ? `${url.hostname} could not be found.`
        : `The link could not be fetched (${code ?? (error as Error).message}).`,
    );
  }
};

function readBody(
  response: IncomingMessage,
  maxBytes: number,
  done: () => void,
): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    response.on('data', (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > maxBytes) {
        done();
        reject(
          new AudioInputError(
            `The linked file is over the ${mb(maxBytes)} limit for one transcription.`,
            'size',
          ),
        );
        return;
      }
      chunks.push(chunk);
    });
    response.on('end', () => {
      resolve(Buffer.concat(chunks, size));
    });
    response.on('error', reject);
    response.on('close', () => {
      if (!response.complete) reject(new AudioInputError('The download of the link broke off.'));
    });
  });
}
