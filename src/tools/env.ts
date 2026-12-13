import type { AudioFetcher } from '../audio/input.js';
import type { Backend } from '../backend/types.js';
import type { Delivery } from '../delivery.js';
import type { Logger } from '../log.js';
import type { VoiceCache } from '../voices.js';
import type { Admission } from './admission.js';
import type { ServerMode } from './errors.js';

/** Everything the tools need, for one connection (stdio) or one request (HTTP). */
export interface ToolEnv {
  mode: ServerMode;
  backend: Backend;
  /** The caller's Bakbak API key; undefined when none is configured. */
  apiKey: string | undefined;
  voices: VoiceCache;
  delivery: Delivery;
  logger: Logger;
  /** Per-key rate limit: seconds to wait when the call is refused, else undefined. */
  rateLimit?: ((apiKey: string) => number | undefined) | undefined;
  /** Hosted mode's size and concurrency limits on the audio tools. */
  admission?: Admission | undefined;
  /** Where relative `file_path`s for speech_to_text start (local mode: the output directory). */
  inputDir?: string | undefined;
  /** Fetches `audio_url` for speech_to_text; defaults to the public-addresses-only fetcher. */
  fetchAudio?: AudioFetcher | undefined;
  /**
   * Hosted mode: the file behind one of this server's own audio links, read
   * from disk instead of over the network. Undefined for any other link;
   * `{ expired: true }` for an own link that no longer exists.
   */
  ownAudio?: ((url: URL) => Promise<OwnAudio | undefined>) | undefined;
}

export type OwnAudio = { path: string } | { expired: true };
