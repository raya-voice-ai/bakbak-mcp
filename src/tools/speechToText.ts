import { readFile, stat } from 'node:fs/promises';

import type { CallToolResult, ServerContext } from '@modelcontextprotocol/server';

import {
  type AudioKind,
  AudioInputError,
  checkAudio,
  fetchAudio,
  parseAudioUrl,
  readAudioFile,
  uploadName,
} from '../audio/input.js';
import { MAX_TRANSCRIBE_BYTES } from '../backend/types.js';
import { fingerprint } from '../util.js';
import type { ToolEnv } from './env.js';
import { apiError, missingKeyError, rateLimitedError, toolError } from './errors.js';
import type { ServerMode } from './errors.js';
import type { SttArgs, SttOutput } from './schemas.js';

/** The tool description; only the sentence about where audio comes from differs by mode. */
export function speechToTextDescription(mode: ServerMode): string {
  const source =
    mode === 'local'
      ? 'Give file_path for a file on this computer, or audio_url for a public link.'
      : 'Give audio_url: a public http(s) link to the file, such as a text_to_speech download link.';
  return [
    "Transcribe speech in a WAV or MP3 file (up to 32 MB) with Bakbak's k1 model: Indian languages and English, including code-mixed speech.",
    source,
    'Uses Bakbak credits for every second of audio, so call it once per file and do not retry a success.',
    'Returns the transcript and the language heard; set timestamps for one segment per utterance with start and end times.',
    'Other formats (M4A, OGG, WebM, FLAC) must be converted to WAV or MP3 first.',
  ].join(' ');
}

/** What a transcription holds in memory at most: the file, and its copy in the upload. */
const HELD_BYTES = 2 * MAX_TRANSCRIBE_BYTES;

interface Source {
  data: Uint8Array;
  kind: AudioKind;
  /** The path or link, as reported back. */
  label: string;
}

/** What to do about audio that could not be used; nothing was spent. */
function inputStep(error: AudioInputError, mode: ServerMode): string {
  switch (error.reason) {
    case 'format':
      return `Convert it to WAV or MP3 (for example: ffmpeg -i input -ac 1 -ar 16000 output.wav)${mode === 'local' ? ' and pass the new file.' : ', put it at a public link, and pass that.'}`;
    case 'size':
      return 'Split the audio into parts under 32 MB, or convert it to MP3 (for example: ffmpeg -i input -ac 1 -b:a 64k output.mp3), and transcribe each part.';
    case 'source':
      return mode === 'local'
        ? 'Check the path or link and try again. For a file on this computer, give its absolute path as file_path.'
        : 'Check the link and try again. It must be a public http(s) link to the file itself, not to a page about it.';
  }
}

async function loadSource(args: SttArgs, env: ToolEnv, signal: AbortSignal): Promise<Source> {
  if (args.file_path !== undefined) {
    const file = await readAudioFile(
      args.file_path,
      env.inputDir ?? process.cwd(),
      MAX_TRANSCRIBE_BYTES,
    );
    return { data: file.data, kind: file.kind, label: file.path };
  }
  const link = args.audio_url ?? '';
  const url = parseAudioUrl(link);
  const own = await env.ownAudio?.(url);
  if (own && 'expired' in own) {
    throw new AudioInputError('That audio link has expired (links last one hour).');
  }
  const data = own
    ? await readOwnAudio(own.path)
    : await (env.fetchAudio ?? fetchAudio)(url, { maxBytes: MAX_TRANSCRIBE_BYTES, signal });
  return {
    data,
    kind: checkAudio(data, 'The linked file', MAX_TRANSCRIBE_BYTES),
    label: link,
  };
}

/** One of this server's own audio files; errors never name its path on the server. */
async function readOwnAudio(filePath: string): Promise<Uint8Array> {
  const info = await stat(filePath).catch(() => undefined);
  if (info && info.size > MAX_TRANSCRIBE_BYTES) {
    throw new AudioInputError(
      `The linked file is ${(info.size / (1024 * 1024)).toFixed(1)} MB, over the 32.0 MB limit for one transcription.`,
      'size',
    );
  }
  const data = info && (await readFile(filePath).catch(() => undefined));
  // Gone between the link check and now: it expired.
  if (!data) throw new AudioInputError('That audio link has expired (links last one hour).');
  return data;
}

function summary(output: SttOutput): string {
  const facts = [
    output.language,
    output.duration_seconds === undefined ? undefined : `${output.duration_seconds} s`,
  ].filter((f) => f !== undefined);
  const head = `Transcript of ${output.source}${facts.length > 0 ? ` (${facts.join(', ')})` : ''}:`;
  return output.transcript === ''
    ? `${head} no speech was recognised.`
    : `${head}\n\n${output.transcript}`;
}

export async function speechToText(
  args: SttArgs,
  env: ToolEnv,
  ctx: ServerContext,
): Promise<CallToolResult> {
  const apiKey = env.apiKey;
  if (!apiKey) return missingKeyError(env.mode);
  if ((args.file_path === undefined) === (args.audio_url === undefined)) {
    return toolError({
      message:
        args.file_path === undefined
          ? 'No audio was given.'
          : 'Both file_path and audio_url were given.',
      next_step: 'Call speech_to_text again with exactly one of file_path or audio_url.',
    });
  }
  const wait = env.rateLimit?.(apiKey);
  if (wait !== undefined) return rateLimitedError(wait);
  const ticket = env.admission?.admitTranscription(fingerprint(apiKey), HELD_BYTES);
  if (ticket && 'refused' in ticket) return toolError(ticket.refused);
  try {
    return await run(args, env, ctx, apiKey);
  } finally {
    ticket?.release();
  }
}

async function run(
  args: SttArgs,
  env: ToolEnv,
  ctx: ServerContext,
  apiKey: string,
): Promise<CallToolResult> {
  const started = performance.now();
  const signal = ctx.mcpReq.signal;
  // Never the path, the link or the transcript: they can be personal.
  const log = env.logger.child({ tool: 'speech_to_text' });
  try {
    const source = await loadSource(args, env, signal);
    const loadedMs = Math.round(performance.now() - started);
    const result = await env.backend.client(apiKey).transcribe(
      {
        audio: source.data,
        filename: uploadName(source.kind),
        language: args.language,
        style: args.style,
      },
      { signal },
    );
    const output: SttOutput = {
      transcript: result.transcript,
      ...(result.language !== undefined && { language: result.language }),
      ...(result.duration_ms !== undefined && {
        duration_seconds: Math.round(result.duration_ms / 10) / 100,
      }),
      ...(args.timestamps && { segments: result.segments }),
      model: 'k1',
      source: source.label,
      ...(result.requestId !== undefined && { request_id: result.requestId }),
    };
    log.info('transcribed', {
      bytes: source.data.byteLength,
      format: source.kind,
      audio_ms: result.duration_ms,
      characters: result.transcript.length,
      request_id: result.requestId,
      load_ms: loadedMs,
      ms: Math.round(performance.now() - started),
    });
    // The transcript is the first block; the JSON block leaves it out so a
    // long transcript is not sent to the model twice.
    const details = { ...output, transcript: undefined };
    return {
      content: [
        { type: 'text', text: summary(output) },
        { type: 'text', text: JSON.stringify(details, null, 2) },
      ],
      structuredContent: output,
    };
  } catch (error) {
    if (signal.aborted) {
      log.info('cancelled');
      return toolError({ message: 'The call was cancelled.', next_step: 'None.' });
    }
    if (error instanceof AudioInputError) {
      return toolError({
        message: error.message,
        next_step: inputStep(error, env.mode),
        retryable: false,
      });
    }
    const info = env.backend.describeError(error);
    if (info) {
      log.warn('api error', {
        error_type: info.type,
        status: info.status,
        error_code: info.errorCode,
        request_id: info.requestId,
        ms: Math.round(performance.now() - started),
      });
      return apiError(info, env.mode, env.backend.baseURL, 'speech_to_text');
    }
    log.error('unexpected error', { error });
    return toolError({
      message:
        env.mode === 'local' && error instanceof Error
          ? `Unexpected error: ${error.message}`
          : 'Unexpected server error.',
      next_step: 'Try again. If it keeps failing, report it to support@getraya.app.',
    });
  }
}
