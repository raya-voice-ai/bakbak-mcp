/**
 * Hosted mode's limits on the audio tools, checked before any credits are
 * spent: a cap on one text_to_speech call's estimated output, a cap on calls
 * running at once per key (counted per tool), and a server-wide budget of
 * bytes held at once: audio being produced, and audio being transcribed
 * (held in memory, about twice: as fetched and as uploaded).
 */

import type { ToolErrorDetails } from './errors.js';

export interface AdmissionOptions {
  /** Most audio one call may produce (estimated), in bytes. */
  maxOutputBytes: number;
  /** Most text_to_speech calls running at once for one key. */
  perKeyConcurrency: number;
  /** Most estimated bytes being produced at once, across all calls. */
  inflightBytes: number;
}

export interface Ticket {
  /** Frees the call's share; call exactly once, when the call ends. */
  release(): void;
}

const MB = 1024 * 1024;
const mb = (bytes: number): string => `${(bytes / MB).toFixed(bytes < 10 * MB ? 1 : 0)} MB`;

export class Admission {
  private readonly running = new Map<string, number>();
  private readonly transcribing = new Map<string, number>();
  private inflight = 0;

  constructor(private readonly options: AdmissionOptions) {}

  /** Admits a call for `owner` expected to produce `estimatedBytes`, or explains why not. */
  admit(owner: string, estimatedBytes: number): Ticket | { refused: ToolErrorDetails } {
    if (estimatedBytes > this.options.maxOutputBytes) {
      return {
        refused: {
          message: `This request could produce up to ${mb(estimatedBytes)} of audio, more than this server makes in one call (${mb(this.options.maxOutputBytes)}).`,
          next_step:
            'Use mp3, pcm_s16le or a lower sample_rate, or split the text across several calls.',
          retryable: false,
        },
      };
    }
    const running = this.running.get(owner) ?? 0;
    if (running >= this.options.perKeyConcurrency) {
      return {
        refused: {
          message: `${running} text_to_speech calls are already running for this API key (the limit is ${this.options.perKeyConcurrency}).`,
          next_step: 'Wait for one of them to finish, then try again.',
          retryable: true,
        },
      };
    }
    if (this.inflight + estimatedBytes > this.options.inflightBytes) {
      return {
        refused: {
          message: 'The server is busy with other long syntheses.',
          next_step: 'Try again in a minute, or use shorter text.',
          retryable: true,
        },
      };
    }
    return this.take(this.running, owner, estimatedBytes);
  }

  /** Admits a speech_to_text call for `owner` that holds up to `bytes` in memory, or explains why not. */
  admitTranscription(owner: string, bytes: number): Ticket | { refused: ToolErrorDetails } {
    const running = this.transcribing.get(owner) ?? 0;
    if (running >= this.options.perKeyConcurrency) {
      return {
        refused: {
          message: `${running} speech_to_text calls are already running for this API key (the limit is ${this.options.perKeyConcurrency}).`,
          next_step: 'Wait for one of them to finish, then try again.',
          retryable: true,
        },
      };
    }
    if (this.inflight + bytes > this.options.inflightBytes) {
      return {
        refused: {
          message: 'The server is busy with other large audio files.',
          next_step: 'Try again in a minute.',
          retryable: true,
        },
      };
    }
    return this.take(this.transcribing, owner, bytes);
  }

  private take(counts: Map<string, number>, owner: string, bytes: number): Ticket {
    counts.set(owner, (counts.get(owner) ?? 0) + 1);
    this.inflight += bytes;
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        this.inflight -= bytes;
        const left = (counts.get(owner) ?? 1) - 1;
        if (left > 0) counts.set(owner, left);
        else counts.delete(owner);
      },
    };
  }
}
