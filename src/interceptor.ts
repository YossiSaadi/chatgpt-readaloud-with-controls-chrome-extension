// Runs in the page's MAIN world at document_start (see manifest.json).
//
// ChatGPT plays read-aloud audio through a detached <audio> element the content
// script cannot reach. Instead, we patch window.fetch: the real
// /backend-api/synthesize audio goes into our own <audio> element (which the
// content script binds its player UI to). Once the real download finishes,
// ChatGPT receives a ~0.2s silent AAC clip so its UI resets without audible
// overlap.
//
// ChatGPT keeps each message's audio in memory and replays it on the next
// "Read aloud" click without a new request. The copy it keeps is our silent
// clip, so we keep the real audio per message and replay it ourselves. We
// detect that replay by behavior, not by button: a click inside a message we
// hold a clip for, followed by ChatGPT starting playback without a request.
// This needs no labels (so it works in every UI language), and clicks that
// never start playback (Copy, thumbs, Stop) can't trigger it.
//
// Only the latest read-aloud plays. Each request is stamped with an id when
// ChatGPT asks for it (i.e. in click order); a download that finishes after a
// newer request started is kept for replay but never played. The element
// carries its request id so the content script binds exactly that clip.
// Closing the player posts CANCEL_PLAYBACK: a download still needed by ChatGPT
// (same page, not yet aborted) finishes and is cached for replay; a download
// ChatGPT already abandoned on a chat switch is aborted and dropped.
//
// This script cannot use chrome.* APIs (MAIN world); it talks to the content
// script via window.postMessage.

const SYNTHESIZE_PATH = '/backend-api/synthesize';
const AUDIO_ELEMENT_ID = 'chatgpt-read-aloud-controls-audio';
const MESSAGE_SOURCE = 'chatgpt-read-aloud-controls';
// A menu item click belongs to the message clicked this recently
const MENU_CLICK_WINDOW_MS = 10_000;

// Self-diagnosis when ChatGPT changes something we rely on. Local console
// only: nothing is sent anywhere.
function warn(reason: string): void {
  console.warn(`[ChatGPT Read Aloud Controls] ${reason}`);
}

// The same debug switch the player reads (src/index.ts); turn it on from the
// page console with localStorage['chatgpt-read-aloud-controls:debug'] = '1'.
// Read lazily on the first debug line, not at document_start — this script
// runs very early, and nothing else here touches localStorage. Local console
// only: nothing is sent anywhere.
let debugFlag: boolean | null = null;
function debugEnabled(): boolean {
  if (debugFlag === null) {
    try {
      debugFlag = localStorage.getItem('chatgpt-read-aloud-controls:debug') === '1';
    } catch {
      debugFlag = false;
    }
  }
  return debugFlag;
}
function debugLog(...args: unknown[]): void {
  if (debugEnabled()) console.log('[ChatGPT Read Aloud Controls]', ...args);
}

// 0.2s of silence, AAC-LC in an ADTS container — the same format synthesize returns.
const SILENT_AAC_BASE64 =
  '//FYQAOf/N4CAExhdmM2Mi4xMS4xMDAAAjBADv/xWEABf/wBGCAH//FYQAF//AEYIAf/8VhAAX/8ARggB//xWEABf/wBGCAH';

// Attributes that carry the message id on the message container (checked in
// order; ChatGPT renames these over time)
const MESSAGE_ID_ATTRIBUTES = ['data-chatgpt-selection-message-id', 'data-dil-message-id', 'data-message-id'];
const MESSAGE_ID_SELECTOR = MESSAGE_ID_ATTRIBUTES.map((name) => `[${name}]`).join(',');
// The id holder is a sibling branch 3 levels above the toolbar buttons today
// (not an ancestor, so closest() can't find it). Staying shallow keeps clicks
// elsewhere on the page from matching some unrelated message.
const MESSAGE_ID_SEARCH_DEPTH = 4;

// ChatGPT starts its replay ~10ms after the click; anything later is not a
// response to that click
const ARM_WINDOW_MS = 1000;

// Clips kept for replay and download, bounded by total size (a minute of
// speech is roughly 0.5–1 MB). Least recently used goes first.
const MAX_CACHED_BYTES = 48 * 1024 * 1024;

// Shown by the OS media controls (Now Playing, media overlay). Without it the
// OS shows the tab title, which is the conversation's title.
const MEDIA_TITLE = 'ChatGPT Read Aloud';

let requestCounter = 0;
const audioCache = new Map<string, Blob>(); // message id → clip, oldest first
// A detached download (ChatGPT cancelled it on a chat switch, but its audio
// keeps playing) per request id: a way to abort it once the player closes.
const inFlight = new Map<string, () => void>();
// Warn-once latches, so a changed codec or missing decoder logs one line, not
// one per clip
let warnedNoStream = false;
let warnedPauseDecode = false;
// Warn-once latch for the live (while-streaming) pause analysis
let warnedStreamAnalysis = false;
// Messages whose clip was dropped to stay under the memory cap. ChatGPT can
// only replay its silent copy of these, so the player says to reload instead.
const evicted = new Set<string>();
// The saved message the user last clicked inside, until ChatGPT plays audio,
// a request goes out, or the window expires
let armed: { messageId: string; at: number } | null = null;
// The read-aloud the user wants to hear now; null after they closed the player
let latestRequestId: string | null = null;
// Request ids of downloads WE originated for the backup Read aloud button, so a
// CANCEL_PLAYBACK for one of them (and only then) aborts that download (1.8.0).
const backupRequestIds = new Set<string>();
// Set true for the single wrapped-fetch call the backup path is about to make,
// so that request stamps itself into backupRequestIds (read synchronously at the
// top of the wrapped fetch, before any await).
let originatingBackup = false;

let cachedBytes = 0;

function cacheClip(messageId: string, blob: Blob): void {
  const previous = audioCache.get(messageId);
  if (previous) {
    audioCache.delete(messageId); // re-insert so it becomes the newest
    cachedBytes -= previous.size;
  }
  audioCache.set(messageId, blob);
  evicted.delete(messageId);
  cachedBytes += blob.size;
  // Map iterates in insertion order, so the first key is the least recently used
  while (audioCache.size > 1 && cachedBytes > MAX_CACHED_BYTES) {
    const [oldestId, oldest] = audioCache.entries().next().value as [string, Blob];
    audioCache.delete(oldestId);
    evicted.add(oldestId);
    cachedBytes -= oldest.size;
  }
}

function messageIdFromUrl(rawUrl: string): string | null {
  try {
    return new URL(rawUrl, window.location.origin).searchParams.get('message_id');
  } catch {
    return null;
  }
}

// Nearest message id around a clicked button: walks up a few levels and, at
// each, looks for the id holder within that subtree, so the closest one wins
function messageIdNear(button: Element): string | null {
  let node: Element | null = button;
  for (let depth = 0; node && depth < MESSAGE_ID_SEARCH_DEPTH; depth++, node = node.parentElement) {
    // Stay inside a message: never climb to <body>/<html>, where querySelector
    // would match the first message anywhere on the page (matches src/index.ts
    // replyForButton), so a button outside any message resolves to no id.
    if (node === document.body || node === document.documentElement) break;
    const holder = node.matches(MESSAGE_ID_SELECTOR) ? node : node.querySelector(MESSAGE_ID_SELECTOR);
    if (!holder) continue;
    for (const name of MESSAGE_ID_ATTRIBUTES) {
      const value = holder.getAttribute(name);
      if (value) return value;
    }
  }
  return null;
}

// The message container holding this id, if it is still in the DOM. ChatGPT
// removes the old conversation's nodes on a chat switch, so a disconnected (or
// missing) node is how we tell a switch from a same-page Stop.
function messageNodeFor(messageId: string | null): Element | null {
  if (!messageId) return null;
  try {
    for (const holder of document.querySelectorAll(MESSAGE_ID_SELECTOR)) {
      for (const name of MESSAGE_ID_ATTRIBUTES) {
        if (holder.getAttribute(name) === messageId) return holder;
      }
    }
  } catch {
    // No querySelectorAll (very old DOM): fall back to the pathname check
  }
  return null;
}

// Messages carry no URL: the synthesize URL holds conversation and message ids
// the content script doesn't need
function postToContentScript(
  type:
    | 'SYNTHESIZE_REQUEST_INTERCEPTED'
    | 'SYNTHESIZE_REQUEST_STREAMING'
    | 'SYNTHESIZE_REQUEST_COMPLETED'
    | 'SYNTHESIZE_REQUEST_FAILED'
    | 'REPLAY_UNAVAILABLE'
    | 'PAUSES'
    | 'PAUSES_PARTIAL',
  requestId: string,
  extra: Record<string, unknown> = {},
): void {
  window.postMessage({ source: MESSAGE_SOURCE, type, requestId, ...extra }, window.location.origin);
}

function isAbort(error: unknown): boolean {
  return (error as { name?: string } | null)?.name === 'AbortError';
}

function silentResponse(): Response {
  const bytes = Uint8Array.from(atob(SILENT_AAC_BASE64), (c) => c.charCodeAt(0));
  return new Response(bytes, {
    status: 200,
    statusText: 'OK',
    headers: { 'content-type': 'audio/aac' },
  });
}

function createAudioElement(requestId: string): HTMLAudioElement {
  const previous = document.getElementById(AUDIO_ELEMENT_ID) as HTMLAudioElement | null;
  if (previous) {
    // Release the previous clip's blob if the content script hasn't already
    // (e.g. rapid consecutive read-alouds)
    if (previous.src.startsWith('blob:')) URL.revokeObjectURL(previous.src);
    if (previous.dataset.downloadUrl) URL.revokeObjectURL(previous.dataset.downloadUrl);
    previous.pause?.();
    previous.remove();
  }
  const audio = document.createElement('audio');
  audio.id = AUDIO_ELEMENT_ID;
  audio.dataset.requestId = requestId;
  audio.style.display = 'none';
  audio.preload = 'auto';
  document.body.appendChild(audio);
  return audio;
}

// Streaming playback: ChatGPT's audio is AAC in ADTS frames, which Chrome's
// MediaSource plays as it arrives when appended in "sequence" mode, whole
// frames at a time (tested with real synthesize output, including playback
// catching up with the download). Playback then starts with the first chunk
// instead of after the whole clip. The full clip is still collected: it is
// cached for replay, offered for download, and — if MediaSource ever rejects
// the stream — swapped in on the same element at the same position.
const STREAM_TYPE = 'audio/aac';
// An ADTS frame is a few hundred bytes; this much without one means the
// stream isn't ADTS
const MAX_UNFRAMED_BYTES = 64 * 1024;
const REPLAY_PIECE_BYTES = 1024 * 1024;
// Stopgap (RT-89): a replay this large is played from a plain Blob instead of
// MediaSource. Queuing a whole long clip for MediaSource at once can exceed the
// browser's buffer quota; the Blob path always works, at the cost of a seek
// timeline Chrome estimates from the bitrate (~9% off), so the player is told
// to turn off the seek map and phrase snapping for it.
const MAX_MEDIASOURCE_REPLAY_BYTES = 10 * 1024 * 1024;

function canStream(contentType: string): boolean {
  try {
    return (
      contentType.startsWith(STREAM_TYPE) &&
      typeof MediaSource !== 'undefined' &&
      MediaSource.isTypeSupported(STREAM_TYPE)
    );
  } catch {
    return false;
  }
}

// Canary: an audio type we can't stream means ChatGPT changed the codec, or
// the browser dropped MediaSource support for it. We still play it (the whole
// clip, once downloaded), but one console line says why streaming is off.
function maybeWarnNoStream(contentType: string): void {
  if (!warnedNoStream && contentType.startsWith('audio/') && !canStream(contentType)) {
    warnedNoStream = true;
    warn(`cannot stream ${contentType}; playing the whole clip once it has downloaded`);
  }
}

// ADTS sampling-frequency table, indexed by (header[2] >> 2) & 15. Indices
// 13–15 are reserved/explicit and so count as "not a rate we handle".
const ADTS_SAMPLE_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

// Bytes at the start of `bytes` that form whole ADTS frames, and how many such
// frames they are. (The frame count feeds the live analysis below.)
function wholeFrames(bytes: Uint8Array): { cut: number; frames: number } {
  let at = 0;
  let frames = 0;
  while (at + 7 <= bytes.length && bytes[at] === 0xff && (bytes[at + 1] & 0xf6) === 0xf0) {
    const length = ((bytes[at + 3] & 0x03) << 11) | (bytes[at + 4] << 3) | (bytes[at + 5] >> 5);
    if (length < 7 || at + length > bytes.length) break;
    at += length;
    frames++;
  }
  return { cut: at, frames };
}

interface ClipStream {
  audio: HTMLAudioElement;
  // Queues bytes for playback; false once streaming has failed or stopped.
  // `frames` is how many whole ADTS frames `bytes` holds, for the live
  // analysis's timeline canary (0 when unknown, e.g. a replay or a partial tail).
  append(bytes: Uint8Array, frames?: number): boolean;
  // Give up streaming; the full clip plays once downloaded
  abandon(reason: string): void;
  // The download is complete: end the stream (or, if it failed, switch the
  // element to the full clip at the same position)
  finish(blob: Blob): void;
}

// onBufferedUpdate (fresh network streams only) is called after each append is
// parsed by MediaSource, with the running count of whole frames appended so far
// and the SourceBuffer's buffered end — the inputs to the live analysis's
// timeline canary (same pipeline, so they must agree within a frame).
function startStream(
  requestId: string,
  onBufferedUpdate?: (appendedFrames: number, bufferedEnd: number | null) => void,
): ClipStream {
  const audio = createAudioElement(requestId);
  audio.dataset.streaming = 'true';
  const source = new MediaSource();
  audio.src = URL.createObjectURL(source);
  let buffer: SourceBuffer | null = null;
  let failed = false;
  let started = false;
  let ending = false;
  let fullClip: string | null = null; // the downloaded clip's URL, once finished
  const queue: { bytes: Uint8Array; frames: number }[] = [];
  let appendedFrames = 0; // whole frames MediaSource has parsed so far
  let inFlightFrames = 0; // frames of the append currently being parsed
  const bufferedEnd = (): number | null => {
    try {
      const ranges = buffer?.buffered;
      if (ranges && ranges.length > 0) return ranges.end(ranges.length - 1);
    } catch {
      // no buffered info available
    }
    return null;
  };

  // Same element, so the player stays bound: play the full clip from where
  // the stream was, at the same speed
  const playFullClip = (url: string): void => {
    const at = audio.currentTime || 0;
    const rate = audio.playbackRate;
    const wasPlaying = started && !audio.paused;
    URL.revokeObjectURL(audio.src);
    audio.src = url;
    // Chrome estimates an ADTS Blob's timeline from its bitrate (~9% off), so
    // the player turns off the seek map and phrase snapping for this clip too
    // (RT-89, fresh clips).
    audio.dataset.approximate = 'true';
    audio.addEventListener(
      'loadedmetadata',
      () => {
        audio.currentTime = at;
        audio.playbackRate = rate; // a new src resets the speed
      },
      { once: true },
    );
    if (wasPlaying || !started) nativePlay.call(audio).catch(() => {});
    setNeutralMediaTitle();
  };
  const fail = (reason: string): void => {
    if (failed) return;
    failed = true;
    warn(`streaming playback failed (${reason}); playing the downloaded clip instead`);
    // Already downloaded: switch now (otherwise finish() will)
    if (fullClip && ours()) playFullClip(fullClip);
  };
  // Still our live element: in the DOM, the current request, and with a src.
  // The src check matters while the player is closing — it clears the src
  // before the element is removed — so a late failure can't revoke a URL and
  // set a new one on an element that is already on its way out (RT-90).
  const ours = (): boolean =>
    audio.isConnected && latestRequestId === requestId && !!audio.getAttribute('src');
  const pump = (): void => {
    if (failed || !buffer || buffer.updating || !ours()) return; // closed or replaced: stop
    const next = queue.shift();
    if (next) {
      inFlightFrames = next.frames;
      try {
        buffer.appendBuffer(next.bytes as Uint8Array<ArrayBuffer>);
      } catch (error) {
        fail(String(error));
      }
      return;
    }
    if (ending && source.readyState === 'open') {
      try {
        source.endOfStream();
      } catch (error) {
        fail(String(error));
      }
    }
  };

  source.addEventListener(
    'sourceopen',
    () => {
      try {
        buffer = source.addSourceBuffer(STREAM_TYPE);
        buffer.mode = 'sequence';
        buffer.addEventListener('updateend', () => {
          if (!started && ours()) {
            started = true;
            setNeutralMediaTitle();
            nativePlay.call(audio).catch(() => {});
            // A short clip may finish downloading first: then COMPLETED
            // already bound the player
            if (!ending) postToContentScript('SYNTHESIZE_REQUEST_STREAMING', requestId);
          }
          // An append just parsed: tell the live analysis how much audio is now
          // buffered, so its timeline canary runs on the same clock as playback.
          if (inFlightFrames > 0) {
            appendedFrames += inFlightFrames;
            inFlightFrames = 0;
            // The live analysis must never throw into playback's updateend.
            try {
              onBufferedUpdate?.(appendedFrames, bufferedEnd());
            } catch {
              // analysis is best-effort; never let it disturb the stream
            }
          }
          pump();
        });
        buffer.addEventListener('error', () => fail('source buffer error'));
        pump();
      } catch (error) {
        fail(String(error));
      }
    },
    { once: true },
  );
  // (an emptied src means the player was closed, not a decode failure)
  audio.addEventListener('error', () => {
    if (audio.getAttribute('src')) fail(`media error ${audio.error?.code ?? ''}`);
  });

  return {
    audio,
    abandon: fail,
    append(bytes, frames = 0) {
      if (failed || !ours()) return false;
      queue.push({ bytes, frames });
      pump();
      return true;
    },
    finish(blob) {
      const downloadUrl = URL.createObjectURL(blob);
      audio.dataset.downloadUrl = downloadUrl;
      fullClip = downloadUrl;
      if (failed && ours()) {
        playFullClip(downloadUrl);
      } else {
        ending = true;
        pump();
      }
      delete audio.dataset.streaming;
    },
  };
}

// Pauses in the speech (start, end in seconds), so the player can land its
// skips at the start of a phrase instead of mid-word. Measured once the clip
// is complete, at a low sample rate (enough to find silence, light on memory).
const PAUSE_SAMPLE_RATE = 8000;
const PAUSE_MIN_SECONDS = 0.12;
const pausesByClip = new WeakMap<Blob, number[][]>();

// Silent stretches: 10 ms windows well below the speech level
function findPauses(samples: Float32Array, rate: number): number[][] {
  const hop = Math.max(1, Math.round(rate / 100));
  const levels: number[] = [];
  for (let at = 0; at + hop <= samples.length; at += hop) {
    let sum = 0;
    for (let i = at; i < at + hop; i++) sum += samples[i] * samples[i];
    levels.push(Math.sqrt(sum / hop));
  }
  if (!levels.length) return [];
  const speech = [...levels].sort((a, b) => a - b)[Math.floor(levels.length * 0.7)];
  const quiet = speech * 0.06;
  const minWindows = Math.round(PAUSE_MIN_SECONDS * 100);
  const pauses: number[][] = [];
  let start = -1;
  levels.forEach((level, i) => {
    if (level < quiet) {
      if (start < 0) start = i;
    } else if (start >= 0) {
      // Inner pauses only: not the clip's leading silence
      if (i - start >= minWindows && start > 0) pauses.push([start / 100, i / 100]);
      start = -1;
    }
  });
  return pauses;
}

async function reportPauses(requestId: string, blob: Blob, debug?: StreamDebug): Promise<void> {
  // A superseded clip's pauses are never used (the player reset for the newer
  // one and the report below is dropped anyway), so skip the whole-clip decode
  // rather than spend it on a clip that is no longer current (RT-91).
  if (requestId !== latestRequestId) return;
  // Always report once, even when there are no pauses: an empty list tells the
  // player "pauses are known, there just aren't any" so the Follow button stops
  // waiting on "loading" (RT-84). Skips then move exactly 10 seconds.
  let pauses: number[][] = [];
  let durationSeconds: number | null = null;
  try {
    const cached = pausesByClip.get(blob);
    if (cached) {
      pauses = cached;
    } else if (typeof OfflineAudioContext !== 'undefined') {
      const buffer = await blob.arrayBuffer();
      // A newer read-aloud can start while we read the blob: don't burn a
      // decodeAudioData on a clip that just became stale (RT-91).
      if (requestId !== latestRequestId) return;
      const decoded = await new OfflineAudioContext(1, 1, PAUSE_SAMPLE_RATE).decodeAudioData(buffer);
      pauses = findPauses(decoded.getChannelData(0), decoded.sampleRate);
      durationSeconds = decoded.length / decoded.sampleRate;
      pausesByClip.set(blob, pauses);
    }
    // else: no decoder in this browser — report no pauses
  } catch {
    // A changed codec or missing decoder: one line, once, so it's visible
    // without spamming. Fall through and report no pauses.
    if (!warnedPauseDecode) {
      warnedPauseDecode = true;
      warn('could not analyse the clip for pauses; skips will move exactly 10 seconds');
    }
    pauses = [];
  }
  // The final PAUSES replaces any provisional ones the live analysis posted.
  if (requestId === latestRequestId) postToContentScript('PAUSES', requestId, { pauses });
  // Owner's live metric (debug console only): how well the while-streaming
  // analysis agreed with this final, authoritative list, plus download timing.
  if (debug && debugEnabled()) logStreamDebug(debug, pauses, durationSeconds);
}

// Per-clip diagnostics for the live analysis, gathered only when debug is on.
interface StreamDebug {
  contentLength: number | null;
  bytes: number;
  downloadMs: number;
  firstByteMs: number | null;
  // Audio seconds downloaded ÷ wall seconds from first to last byte (>1 means
  // the download outran real-time playback).
  realtimeRatio: number | null;
  // Look-ahead (frames fed × frame seconds − playback position) sampled every
  // few seconds of download and at the end.
  lookAhead: { at: string; seconds: number }[];
  analysis: PauseAnalysis | null;
}

function logStreamDebug(debug: StreamDebug, finalPauses: number[][], durationSeconds: number | null): void {
  const a = debug.analysis;
  const partials = a?.postedPauses() ?? [];
  const lastTo = a?.lastTo() ?? 0;
  const WITHIN = 0.03; // 30 ms
  // Only final pauses the stream could already have seen (ending by the last
  // analysed time); compare on pause ENDS (phrase starts).
  const finalEnds = finalPauses.filter(([, end]) => end <= lastTo + WITHIN).map(([, end]) => end);
  const partialEnds = partials.map(([, end]) => end);
  const matchedFinal = finalEnds.filter((fe) => partialEnds.some((pe) => Math.abs(pe - fe) <= WITHIN));
  const matchedPartial = partialEnds.filter((pe) => finalEnds.some((fe) => Math.abs(pe - fe) <= WITHIN));
  // Signed median end offset (partial − final, ms) over the nearest pairs. A
  // wider ~150 ms window than the match tolerance, so the offset still surfaces
  // when the streaming and whole-clip timelines sit a little apart.
  const OFFSET_WINDOW = 0.15;
  const offsets: number[] = [];
  for (const fe of finalEnds) {
    let best: number | null = null;
    for (const pe of partialEnds) if (best === null || Math.abs(pe - fe) < Math.abs(best)) best = pe - fe;
    if (best !== null && Math.abs(best) <= OFFSET_WINDOW) offsets.push(best * 1000);
  }
  offsets.sort((x, y) => x - y);
  debugLog('live analysis stats', {
    contentLength: debug.contentLength,
    bytes: debug.bytes,
    downloadMs: debug.downloadMs,
    firstByteMs: debug.firstByteMs,
    bytesPerSecond: debug.downloadMs > 0 ? Math.round((debug.bytes / debug.downloadMs) * 1000) : null,
    realtimeRatio: debug.realtimeRatio,
    lookAhead: debug.lookAhead,
    stopReason: a?.stopReason() ?? null,
    partialPosts: a?.partialPosts() ?? 0,
    partialPauses: partials.length,
    lastAnalysedTo: lastTo,
    durationSeconds,
    coverage: durationSeconds ? lastTo / durationSeconds : null,
    recallOnEnds: finalEnds.length ? matchedFinal.length / finalEnds.length : null,
    precisionOnEnds: partialEnds.length ? matchedPartial.length / partialEnds.length : null,
    medianEndOffsetMs: offsets.length ? offsets[Math.floor(offsets.length / 2)] : null,
  });
}

// Live pause analysis for a FRESH network stream: decode whole ADTS frames as
// they arrive with a WebCodecs AudioDecoder and post PAUSES_PARTIAL as pauses
// close, so skips can phrase-snap while the clip is still downloading. The
// whole-clip decode + final PAUSES (reportPauses) stay the source of truth and
// replace these. Fails closed on any surprise (see the stop() reasons): the
// clip simply keeps today's behaviour and one warn() line is logged. Never
// created for replays (they take the whole-blob path and the pausesByClip cache).
interface PauseAnalysis {
  feed(frameBytes: Uint8Array): void;
  stop(reason: string): void;
  finish(): void;
  // Called by the stream after each append is parsed by MediaSource: the
  // running whole-frame count and the SourceBuffer's buffered end. Drives the
  // timeline canary on the same clock as playback.
  onBufferedUpdate(appendedFrames: number, bufferedEnd: number | null): void;
  analysedSeconds(): number;
  framesFed(): number;
  frameSeconds(): number;
  postedPauses(): number[][];
  partialPosts(): number;
  lastTo(): number;
  stopReason(): string | null;
}

function startPauseAnalysis(requestId: string): PauseAnalysis | null {
  if (typeof AudioDecoder === 'undefined' || typeof EncodedAudioChunk === 'undefined') return null;

  const MIN_ANALYSIS_SECONDS = 3; // the 70th-percentile threshold is unstable before this
  const POST_MIN_INTERVAL_MS = 250; // at most 4 posts a second
  const POST_EVERY_SECONDS = 0.5; // ...and at least one every 0.5 s of audio
  const QUIET_RATIO = 0.06; // same rule as findPauses (~:453)
  const PERCENTILE = 0.7; // ...the 70th percentile of levels so far
  const BINS = 64; // log-histogram bins (constant memory)
  const LOG_MIN = -5; // 1e-5 (near silence)
  const LOG_MAX = 0; // 1.0 (full scale)
  const CANARY_FRAMES = 1.5; // buffered end may lag our frame count by this many frames

  let stopped = false;
  let stopReasonText: string | null = null;
  let configured = false;
  let configuring = false;
  let decoder: AudioDecoder | null = null;

  let sampleRateIndex = -1;
  let sampleRate = 0;
  let channels = 1;
  let frameDuration = 0; // one AAC frame, seconds (1024 / sampleRate)
  let frameIndex = 0; // frames fed to the decoder
  let outputFrames = 0; // AudioData outputs seen (for the timestamp sanity check)
  const pending: EncodedAudioChunk[] = []; // chunks fed before the async config resolved

  // Downsample to ~8 kHz (average `g` neighbours) then take 10 ms RMS windows,
  // so levels resemble the 8 kHz final path (findPauses). windowSeconds is the
  // true window length (exact only when sampleRate / g is a whole 100ths; for
  // 44.1/22.05/11.025 kHz it is ~10 ms, so all times use it rather than /100).
  let g = 1;
  let windowSamples = 80;
  let windowSeconds = 0.01;
  let minWindows = Math.round(PAUSE_MIN_SECONDS / 0.01);
  let downSum = 0;
  let downCount = 0;
  let winSum = 0;
  let winCount = 0;
  let windowIndex = 0; // completed windows; windowIndex × windowSeconds = analysed seconds

  // 70th percentile of window levels so far, via a 64-bin log histogram
  const hist = new Int32Array(BINS);
  let histTotal = 0;

  // Pause detection, mirroring findPauses
  let pauseStart = -1;
  const closedPauses: number[][] = [];
  const posted: number[][] = [];
  let postedCount = 0;
  let postCalls = 0;
  let lastPostWall = 0;
  let lastPostedTo = 0;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;

  const analysed = (): number => windowIndex * windowSeconds;

  const warnOnce = (): void => {
    if (!warnedStreamAnalysis) {
      warnedStreamAnalysis = true;
      warn('could not analyse audio while it streamed; skips still snap once the clip has fully downloaded');
    }
  };

  const stop = (reason: string): void => {
    if (stopped) return;
    stopped = true;
    stopReasonText = reason;
    debugLog('live analysis stopped', { requestId, reason });
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    try {
      decoder?.close();
    } catch {
      // already closed
    }
    decoder = null;
    pending.length = 0;
  };

  const levelBin = (level: number): number => {
    if (!(level > 0)) return 0;
    const b = Math.floor(((Math.log10(level) - LOG_MIN) / (LOG_MAX - LOG_MIN)) * BINS);
    return b < 0 ? 0 : b > BINS - 1 ? BINS - 1 : b;
  };
  const percentileLevel = (): number => {
    const target = histTotal * PERCENTILE;
    let cum = 0;
    let b = 0;
    for (; b < BINS - 1; b++) {
      cum += hist[b];
      if (cum >= target) break;
    }
    return Math.pow(10, LOG_MIN + ((b + 0.5) / BINS) * (LOG_MAX - LOG_MIN));
  };

  // Post the pauses closed since the last post (delta-only), plus the current
  // analysed time. Unconditional: callers gate on timing/eligibility.
  const sendDelta = (): void => {
    const delta = closedPauses.slice(postedCount);
    postedCount = closedPauses.length;
    for (const p of delta) posted.push(p);
    lastPostWall = Date.now();
    lastPostedTo = analysed();
    postCalls++;
    postToContentScript('PAUSES_PARTIAL', requestId, { to: lastPostedTo, pauses: delta });
  };

  const eligible = (): boolean => {
    if (stopped) return false;
    if (requestId !== latestRequestId) {
      stop('superseded or player closed');
      return false;
    }
    // Nothing in the first 3 s: the threshold is still settling. Pauses that
    // close before then are not dropped — they ride out in the first post.
    if (analysed() < MIN_ANALYSIS_SECONDS) return false;
    return closedPauses.length > postedCount || analysed() - lastPostedTo >= POST_EVERY_SECONDS;
  };

  const maybePost = (): void => {
    if (!eligible()) return;
    const wait = POST_MIN_INTERVAL_MS - (Date.now() - lastPostWall);
    if (wait > 0) {
      // Throttled (max 4/s). Make sure this delta still goes out even if no
      // more audio arrives, by retrying once the window has passed.
      if (flushTimer === null) {
        flushTimer = setTimeout(() => {
          flushTimer = null;
          if (eligible()) sendDelta(); // the real-time window has elapsed: force it
        }, wait);
      }
      return;
    }
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    sendDelta();
  };

  const onWindow = (level: number): void => {
    hist[levelBin(level)]++;
    histTotal++;
    const quiet = percentileLevel() * QUIET_RATIO;
    if (level < quiet) {
      if (pauseStart < 0) pauseStart = windowIndex;
    } else if (pauseStart >= 0) {
      // Inner pauses only (not the clip's leading silence)
      if (windowIndex - pauseStart >= minWindows && pauseStart > 0) {
        closedPauses.push([pauseStart * windowSeconds, windowIndex * windowSeconds]);
      }
      pauseStart = -1;
    }
    windowIndex++;
  };

  // Plane-0 samples of a decoded AudioData as Float32 in [-1, 1], or null for a
  // sample format we don't handle (so the caller fails closed).
  const planeZero = (data: AudioData): Float32Array | null => {
    const format = data.format ?? '';
    try {
      const size = data.allocationSize({ planeIndex: 0 });
      if (format === 'f32' || format === 'f32-planar') {
        const out = new Float32Array(size / 4);
        data.copyTo(out, { planeIndex: 0 });
        return out;
      }
      if (format === 's16' || format === 's16-planar') {
        const raw = new Int16Array(size / 2);
        data.copyTo(raw, { planeIndex: 0 });
        const out = new Float32Array(raw.length);
        for (let i = 0; i < raw.length; i++) out[i] = raw[i] / 32768;
        return out;
      }
    } catch {
      // fall through: treated as an unexpected format
    }
    return null;
  };

  const onOutput = (data: AudioData): void => {
    if (stopped) {
      try {
        data.close();
      } catch {
        // ignore
      }
      return;
    }
    // The decoded output must match what we configured for, in order; anything
    // else means our assumptions are off, so fail closed.
    const interleaved = !String(data.format ?? '').includes('planar');
    const microsPerFrame = (1024 * 1e6) / sampleRate;
    const timestampOff = Math.abs((data.timestamp ?? 0) - outputFrames * microsPerFrame) > microsPerFrame;
    if (data.sampleRate !== sampleRate || (interleaved && (data.numberOfChannels ?? 1) > 1) || timestampOff) {
      try {
        data.close();
      } catch {
        // ignore
      }
      warnOnce();
      stop('unexpected decoder output shape');
      return;
    }
    outputFrames++;
    const samples = planeZero(data);
    try {
      data.close();
    } catch {
      // ignore
    }
    if (!samples) {
      warnOnce();
      stop('unexpected sample format');
      return;
    }
    for (let i = 0; i < samples.length; i++) {
      downSum += samples[i];
      if (++downCount === g) {
        const ds = downSum / g;
        downSum = 0;
        downCount = 0;
        winSum += ds * ds;
        if (++winCount === windowSamples) {
          onWindow(Math.sqrt(winSum / windowSamples));
          winSum = 0;
          winCount = 0;
        }
      }
    }
    maybePost();
  };

  const onError = (err: unknown): void => {
    warnOnce();
    stop(`decoder error: ${(err as { message?: string } | null)?.message ?? String(err)}`);
  };

  const configure = (): void => {
    if (configuring || configured || stopped) return;
    configuring = true;
    const config = { codec: 'mp4a.40.2', sampleRate, numberOfChannels: channels };
    // No `description` is given on purpose: per the W3C AAC registration that
    // selects ADTS framing, which is exactly what ChatGPT's stream is.
    Promise.resolve()
      .then(() => AudioDecoder.isConfigSupported(config))
      .then((support) => {
        if (stopped) return;
        if (!support || support.supported !== true) {
          warnOnce();
          stop('unsupported decoder config');
          return;
        }
        decoder = new AudioDecoder({ output: onOutput, error: onError });
        decoder.configure(config);
        configured = true;
        try {
          for (const chunk of pending) decoder.decode(chunk);
        } catch (err) {
          warnOnce();
          stop(`decode threw: ${String(err)}`);
          return;
        }
        pending.length = 0;
      })
      .catch((err) => {
        warnOnce();
        stop(`config check failed: ${String(err)}`);
      });
  };

  return {
    analysedSeconds: analysed,
    framesFed: () => frameIndex,
    frameSeconds: () => frameDuration,
    postedPauses: () => posted,
    partialPosts: () => postCalls,
    lastTo: () => lastPostedTo,
    stopReason: () => stopReasonText,
    stop,
    onBufferedUpdate: (appendedFrames, bufferedEndSeconds) => {
      if (stopped || sampleRate === 0 || bufferedEndSeconds === null) return;
      if (Math.abs(bufferedEndSeconds - appendedFrames * frameDuration) > CANARY_FRAMES * frameDuration) {
        debugLog('live analysis canary mismatch', { requestId, appendedFrames, bufferedEndSeconds });
        warnOnce();
        stop('timeline canary');
      }
    },
    finish: () => {
      if (stopped) return;
      // Download complete. Post any last throttled delta now (so it is never
      // lost), then drain the decoder's in-flight frames so the tail is
      // analysed too, post whatever that closes, and stop. The final PAUSES
      // replaces all of this, so draining is best-effort.
      if (eligible()) sendDelta();
      const d = decoder;
      if (!d) {
        stop('download complete');
        return;
      }
      Promise.resolve()
        .then(() => d.flush())
        .then(() => {
          if (eligible()) sendDelta();
        })
        .catch(() => {
          // a flush error is just a reason to stop; nothing to report
        })
        .finally(() => stop('download complete'));
    },
    feed(frameBytes) {
      if (stopped) return;
      if (requestId !== latestRequestId) {
        stop('superseded or player closed');
        return;
      }
      // A decode (or anything here) must never throw into the download loop:
      // fail closed so ChatGPT's response and our download are untouched.
      try {
        let at = 0;
        while (at + 7 <= frameBytes.length) {
          const b = frameBytes.subarray(at);
          if (b[0] !== 0xff || (b[1] & 0xf6) !== 0xf0) {
            stop('not an ADTS frame');
            return;
          }
          const length = ((b[3] & 0x03) << 11) | (b[4] << 3) | (b[5] >> 5);
          if (length < 7 || at + length > frameBytes.length) break; // incomplete trailing frame
          if ((b[6] & 3) !== 0) {
            // More than one raw data block: our 1024-sample-per-frame timing
            // math would be wrong, so don't analyse this clip.
            stop('more than one raw data block per frame');
            return;
          }
          const srIndex = (b[2] >> 2) & 15;
          if (srIndex >= ADTS_SAMPLE_RATES.length) {
            stop('reserved sample rate index');
            return;
          }
          if (sampleRateIndex < 0) {
            const channelConfig = ((b[2] & 1) << 2) | (b[3] >> 6);
            // 0 = defined elsewhere, 7 = 7.1 — neither is the mono/stereo we expect
            if (channelConfig === 0 || channelConfig === 7) {
              stop('unsupported channel configuration');
              return;
            }
            sampleRateIndex = srIndex;
            sampleRate = ADTS_SAMPLE_RATES[srIndex];
            channels = channelConfig;
            g = Math.max(1, Math.round(sampleRate / PAUSE_SAMPLE_RATE));
            windowSamples = Math.max(1, Math.round(sampleRate / g / 100));
            windowSeconds = (windowSamples * g) / sampleRate;
            minWindows = Math.max(1, Math.round(PAUSE_MIN_SECONDS / windowSeconds));
            frameDuration = 1024 / sampleRate;
            configure();
          } else if (srIndex !== sampleRateIndex) {
            stop('sample rate changed mid-clip');
            return;
          }
          const chunk = new EncodedAudioChunk({
            type: 'key',
            timestamp: Math.round((frameIndex * 1024 * 1e6) / sampleRate),
            data: b.slice(0, length),
          });
          frameIndex++;
          if (configured && decoder) decoder.decode(chunk);
          else pending.push(chunk);
          at += length;
        }
      } catch (err) {
        warnOnce();
        stop(`analysis threw: ${String(err)}`);
      }
    },
  };
}

// The download failed or was cancelled: stop a stream that's still playing
function dropStream(stream: ClipStream | null): void {
  if (!stream || !stream.audio.isConnected) return;
  stream.audio.pause();
  URL.revokeObjectURL(stream.audio.src);
  stream.audio.remove();
}

// Without MediaSource support (or for another audio type) the whole clip is
// buffered into a Blob and played once downloaded; the player shows a
// loading state until then.
function playBlob(requestId: string, blob: Blob): void {
  const audio = createAudioElement(requestId);
  audio.src = URL.createObjectURL(blob);
  setNeutralMediaTitle();
  // Follows a Read aloud click (the user's, or continuous listening's); if
  // the browser blocks autoplay, the player's play button works.
  nativePlay.call(audio).catch(() => {});
}

// Set before playback starts, so the OS never shows the conversation title.
// The content script adds the media-key handlers once it binds.
function setNeutralMediaTitle(): void {
  try {
    if (typeof navigator !== 'undefined' && navigator.mediaSession) {
      navigator.mediaSession.metadata = new MediaMetadata({ title: MEDIA_TITLE });
    }
  } catch {
    // Media Session is optional
  }
}

// ChatGPT replayed a message whose clip we dropped: only silence would play
function reportEvicted(): void {
  const requestId = `ra-${++requestCounter}`;
  latestRequestId = requestId;
  postToContentScript('REPLAY_UNAVAILABLE', requestId);
}

// Plays a clip we already have, announcing it to the content script exactly
// like a fresh download so the player UI binds the same way
// An AAC clip replays through MediaSource too: played from a plain Blob,
// Chrome estimates the duration and seek positions of ADTS from its bitrate
// (measured 9% off on real ChatGPT audio), so seeks would land in the wrong
// place; MediaSource times every frame exactly.
function replayFromCache(messageId: string): void {
  const blob = audioCache.get(messageId);
  if (!blob) return;
  cacheClip(messageId, blob); // most recently used
  const requestId = `ra-${++requestCounter}`;
  latestRequestId = requestId;
  postToContentScript('SYNTHESIZE_REQUEST_INTERCEPTED', requestId, { fromClick: true }); // armed by a click
  // A clip we can't stream, or one so large that feeding it to MediaSource
  // could blow the buffer quota, plays from a plain Blob instead. Its timeline
  // is then approximate, so the player turns off the seek map and phrase
  // snapping for it (RT-89).
  if (!canStream(blob.type) || blob.size > MAX_MEDIASOURCE_REPLAY_BYTES) {
    const approximateTimeline = blob.size > MAX_MEDIASOURCE_REPLAY_BYTES;
    maybeWarnNoStream(blob.type);
    debugLog('replay from a blob', { bytes: blob.size, type: blob.type, approximateTimeline });
    playBlob(requestId, blob);
    postToContentScript('SYNTHESIZE_REQUEST_COMPLETED', requestId, { statusCode: 200, approximateTimeline });
    // An approximate timeline can't line up with absolute pause times, so
    // there is nothing useful to report (and the decode is skipped).
    if (!approximateTimeline) void reportPauses(requestId, blob);
    return;
  }
  const stream = startStream(requestId);
  debugLog('replay through MediaSource', { bytes: blob.size, type: blob.type });
  void blob
    .arrayBuffer()
    .then((buffer) => {
      if (!stream.audio.isConnected) return; // closed or replaced meanwhile
      const bytes = new Uint8Array(buffer);
      const { cut } = wholeFrames(bytes);
      if (cut > 0) {
        // Whole frames only, and split so no single append is enormous. (This
        // does not sidestep the buffer quota — the whole clip is still queued
        // at once — which is why very large replays take the Blob path above.)
        for (let at = 0; at < cut; ) {
          const piece = wholeFrames(bytes.subarray(at, Math.min(cut, at + REPLAY_PIECE_BYTES))).cut || cut - at;
          stream.append(bytes.subarray(at, at + piece));
          at += piece;
        }
      } else stream.abandon('no ADTS frames');
      stream.finish(blob);
      postToContentScript('SYNTHESIZE_REQUEST_COMPLETED', requestId, { statusCode: 200 });
      void reportPauses(requestId, blob);
    })
    .catch((error) => {
      dropStream(stream);
      warn(`could not replay the saved clip (${String(error)})`);
      postToContentScript('SYNTHESIZE_REQUEST_FAILED', requestId, {
        error: `Audio replay failed: ${String(error)}`,
      });
    });
}

// The user closed the player while this request was still loading: its
// download is kept for replay but must not start playing. A page script could
// forge this message too, but it can only stop audio.
window.addEventListener('message', (event: MessageEvent) => {
  if (event.source !== window || event.data?.source !== MESSAGE_SOURCE) return;
  if (event.data.type !== 'CANCEL_PLAYBACK') return;
  const { requestId } = event.data;
  if (requestId === latestRequestId) latestRequestId = null;
  // A backup read-aloud we originated has no ChatGPT caller to cancel it, so
  // the player closing must abort it directly (I2) — but only when THIS cancel
  // is for the backup's own request, so an unrelated close never cuts it.
  if (backupRequestIds.has(requestId)) currentBackupAbort?.abort();
  // A download ChatGPT already cancelled (a chat switch) is still running
  // detached so its audio keeps playing. Now that the player is closed, stop
  // it — but only if it is detached, so a live same-page request still gets
  // the response ChatGPT asked for (RT-90).
  inFlight.get(requestId)?.();
  // The download may have finished (and started playing) just before this
  // message was delivered: stop that clip too
  const audio = document.getElementById(AUDIO_ELEMENT_ID) as HTMLAudioElement | null;
  if (audio && audio.dataset.requestId === requestId) {
    audio.pause();
    if (audio.src.startsWith('blob:')) URL.revokeObjectURL(audio.src);
    audio.remove();
  }
});

// Which message the user last clicked a button in. Read aloud may sit in a
// "More actions" menu rendered outside the message (a portal): a menu item
// click then belongs to the message whose button opened the menu.
let lastMessageClick: { messageId: string; at: number } | null = null;

function clickedMessageId(target: Element | null): string | null {
  const control = target?.closest?.('button, [role="menuitem"]');
  if (!control) return null;
  const near = messageIdNear(control);
  if (near) {
    lastMessageClick = { messageId: near, at: Date.now() };
    return near;
  }
  const fromMenu = control.matches('[role="menuitem"]') && lastMessageClick;
  return fromMenu && Date.now() - fromMenu.at < MENU_CLICK_WINDOW_MS ? fromMenu.messageId : null;
}

// Arm on a click inside a message we hold a clip for. Only button and menu
// item clicks walk the DOM, a few levels at most.
document.addEventListener(
  'click',
  (event) => {
    armed = null;
    const messageId = clickedMessageId(event.target as Element | null);
    if (messageId && (audioCache.has(messageId) || evicted.has(messageId))) armed = { messageId, at: Date.now() };
  },
  { capture: true, passive: true },
);

// Whether this request is for the message the user (or continuous
// listening) just clicked in — only then may the player treat that click as
// the request's source. A boolean, so no id leaves this script.
function fromClick(messageId: string | null): boolean {
  return (
    !!messageId &&
    lastMessageClick?.messageId === messageId &&
    Date.now() - lastMessageClick.at < MENU_CLICK_WINDOW_MS
  );
}

// ChatGPT starting playback while armed means it is replaying its silent copy
// from memory (a fresh read-aloud would have sent a request, which disarms).
// When not armed this costs one null check per play() call.
const nativePlay = HTMLMediaElement.prototype.play;
HTMLMediaElement.prototype.play = function (this: HTMLMediaElement): Promise<void> {
  if (armed && this.id !== AUDIO_ELEMENT_ID) {
    const { messageId, at } = armed;
    armed = null; // one-shot, and before replaying so nothing re-enters
    try {
      // Skip video and live streams (voice mode uses srcObject)
      if (this.tagName === 'AUDIO' && !this.srcObject && Date.now() - at <= ARM_WINDOW_MS) {
        if (audioCache.has(messageId)) replayFromCache(messageId);
        else reportEvicted();
      }
    } catch {
      // Never let our replay break ChatGPT's own playback
    }
  }
  return nativePlay.call(this);
};

// Match on the parsed pathname, not a raw substring — a URL that merely
// *contains* "/backend-api/synthesize" in a query param or fragment must not
// be captured (swallowing a non-audio response would corrupt ChatGPT's state).
function isSynthesizeRequest(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl, window.location.origin);
    // Same origin only — a page fetch to another host with this pathname must
    // not be captured
    return url.origin === window.location.origin && url.pathname === SYNTHESIZE_PATH;
  } catch {
    return false;
  }
}

const originalFetch = window.fetch;
// Our own reference to the wrapped fetch. The backup path calls THIS (not
// window.fetch), so if a later page script replaces window.fetch, our request —
// which carries the session token — still goes only through our wrapper and the
// real fetch, never a script's replacement (defense-in-depth, L1).
const wrappedFetch = async function (
  this: unknown,
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const url =
    typeof input === 'string' ? input : input instanceof URL ? input.href : (input?.url ?? '');

  if (!isSynthesizeRequest(url)) {
    return originalFetch.call(this, input, init);
  }

  // A real request means this is not a replay from memory
  armed = null;
  const messageId = messageIdFromUrl(url);
  if (!messageId) warn('synthesize request without a message id: replay will need a new request');

  const requestId = `ra-${++requestCounter}`;
  latestRequestId = requestId;
  // A backup read-aloud we originated: remember its request id so a later
  // CANCEL_PLAYBACK for THIS id (and only this id) aborts the download.
  if (originatingBackup) {
    backupRequestIds.add(requestId);
    originatingBackup = false;
  }
  postToContentScript('SYNTHESIZE_REQUEST_INTERCEPTED', requestId, { fromClick: fromClick(messageId) });

  // Our download follows ChatGPT's request but not its cancel signal: when
  // the user switches chats, ChatGPT cancels it, yet the audio (already
  // playing while it streams in) keeps going, as it does once downloaded.
  // ChatGPT's own Stop on the same page still cancels it. ChatGPT always
  // gets the cancel it asked for.
  const callerSignal = init?.signal ?? (input instanceof Request ? input.signal : null);
  const ours = new AbortController();
  const startPage = window.location.pathname;
  // The reply this clip belongs to, captured now while it is in the DOM.
  const clickedNode = messageNodeFor(messageId);
  const ourInit: RequestInit = { ...init, signal: ours.signal };
  const ourInput = input instanceof Request ? new Request(input, { signal: ours.signal }) : input;
  const callerGone = new Promise<never>((_, reject) => {
    if (!callerSignal) return;
    const onAbort = (): void => {
      // Treat it as a Stop (abort our download too) only when BOTH signals
      // agree: the URL is unchanged AND the reply is still on the page. The
      // node is re-queried now, because React may have remounted it with the
      // same id. When in doubt we keep playing — relative to the old
      // URL-only rule this can only turn a Stop into a switch, never the
      // reverse (RT-86).
      const samePath = window.location.pathname === startPage;
      const replyHere = !clickedNode || clickedNode.isConnected || !!messageNodeFor(messageId);
      const isStop = samePath && replyHere;
      if (isStop) {
        ours.abort(callerSignal.reason);
        // If a navigation follows within 500 ms, this "Stop" may really have
        // been a chat switch we classified too early — one local line, no
        // page-global hooks.
        setTimeout(() => {
          if (window.location.pathname !== startPage || (clickedNode && !messageNodeFor(messageId))) {
            warn('an abort treated as Stop was followed by a page change within 500 ms; if audio was cut on a chat switch, this is why');
          }
        }, 500);
      }
      reject(callerSignal.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
    };
    if (callerSignal.aborted) onAbort();
    else callerSignal.addEventListener('abort', onAbort, { once: true });
  });

  // A detached download (ChatGPT cancelled it on a switch, we kept going) can
  // be aborted when the player later closes. A live same-page request is left
  // alone so ChatGPT still gets its response (RT-90).
  const abortIfDetached = (): void => {
    if (callerSignal?.aborted && !ours.signal.aborted) {
      ours.abort(callerSignal.reason ?? new DOMException('The read-aloud was closed.', 'AbortError'));
    }
  };
  inFlight.set(requestId, abortIfDetached);

  const download = async (): Promise<Response> => {
    const downloadStartedAt = Date.now();
    let response: Response;
    try {
      response = await originalFetch.call(this, ourInput, ourInit);
    } catch (error) {
      postToContentScript('SYNTHESIZE_REQUEST_FAILED', requestId, {
        error: `Audio request failed before downloading: ${String(error)}`,
        aborted: isAbort(error),
      });
      throw error;
    }

    if (!response.ok || !response.body) {
      postToContentScript('SYNTHESIZE_REQUEST_FAILED', requestId, {
        error: `HTTP ${response.status}`,
      });
      return response;
    }

    // Only substitute the silent clip for a genuine audio response — anything
    // else passes through untouched so ChatGPT's own handling is never broken
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    if (!contentType.startsWith('audio/')) {
      postToContentScript('SYNTHESIZE_REQUEST_FAILED', requestId, {
        error: `Unexpected content-type: ${contentType || '(none)'}`,
      });
      return response;
    }

    let stream: ClipStream | null = null;
    let analysis: PauseAnalysis | null = null;
    // Per-clip diagnostics for the debug console (gathered only when debug is on)
    const contentLength = Number(response.headers.get('content-length')) || null;
    const lookAhead: { at: string; seconds: number }[] = [];
    let firstByteAt: number | null = null;
    let lastByteAt = downloadStartedAt;
    const LOOKAHEAD_SAMPLE_MS = 2000; // sample look-ahead every ~2 s of download
    try {
      // Do not let the caller finish its silent playback while we still need
      // the original response stream. Its playback cleanup can abort the shared
      // request signal, which would cut off our download too.
      let blob: Blob;
      maybeWarnNoStream(contentType); // one line if it's an audio type we can't stream
      if (canStream(contentType) && requestId === latestRequestId) {
        // Fresh network stream: analyse pauses live while it downloads. Replays
        // never reach here, so they never post partials. The analysis must
        // never throw into this loop, so even creating it is guarded.
        try {
          analysis = startPauseAnalysis(requestId);
        } catch {
          analysis = null;
        }
        const liveAnalysis = analysis;
        stream = startStream(requestId, (frames, bufferedSeconds) => liveAnalysis?.onBufferedUpdate(frames, bufferedSeconds));
        const chunks: Uint8Array[] = [];
        const reader = response.body.getReader();
        let carry = new Uint8Array(0);
        let streaming = true;
        let lastSampleAt = downloadStartedAt;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          const nowWall = Date.now();
          if (firstByteAt === null) firstByteAt = nowWall;
          lastByteAt = nowWall;
          // How far the download is ahead of real-time playback, sampled every
          // few seconds (debug console only): frames fed × frame seconds minus
          // the playback position.
          if (debugEnabled() && analysis && nowWall - lastSampleAt >= LOOKAHEAD_SAMPLE_MS) {
            lastSampleAt = nowWall;
            lookAhead.push({
              at: `${Math.round((nowWall - downloadStartedAt) / 1000)}s`,
              seconds: analysis.framesFed() * analysis.frameSeconds() - (stream?.audio.currentTime ?? 0),
            });
          }
          if (!streaming) continue;
          const bytes = new Uint8Array(carry.length + value.length);
          bytes.set(carry);
          bytes.set(value, carry.length);
          const { cut, frames } = wholeFrames(bytes);
          carry = bytes.slice(cut);
          if (cut > 0) {
            const whole = bytes.subarray(0, cut);
            streaming = stream.append(whole, frames);
            if (streaming) analysis?.feed(whole);
            else analysis?.stop('streaming stopped');
          }
          // Not ADTS after all: stop trying (the full clip plays once downloaded)
          else if (carry.length > MAX_UNFRAMED_BYTES) {
            stream.abandon('no ADTS frames');
            analysis?.stop('no ADTS frames');
            streaming = false;
          }
        }
        if (streaming && carry.length) stream.append(carry);
        try {
          analysis?.finish();
        } catch {
          // analysis is best-effort; never let it break the download
        }
        blob = new Blob(chunks as BlobPart[], { type: contentType });
      } else {
        blob = await new Response(response.body).blob();
      }
      if (debugEnabled() && analysis) {
        lookAhead.push({ at: 'end', seconds: analysis.framesFed() * analysis.frameSeconds() - (stream?.audio.currentTime ?? 0) });
      }
      if (messageId) cacheClip(messageId, blob);
      if (stream) {
        // Already playing (or closed/replaced meanwhile: then nothing to do)
        if (stream.audio.isConnected) stream.finish(blob);
      } else if (requestId === latestRequestId) {
        // A newer read-aloud started, or the user closed the player, while we
        // downloaded: keep the clip for replay, but don't play it
        playBlob(requestId, blob);
      }
      debugLog('clip ready', { requestId, bytes: blob.size, type: contentType, streamed: !!stream });
      postToContentScript('SYNTHESIZE_REQUEST_COMPLETED', requestId, {
        statusCode: response.status,
      });
      const wallSeconds = firstByteAt !== null ? (lastByteAt - firstByteAt) / 1000 : 0;
      void reportPauses(requestId, blob, {
        contentLength,
        bytes: blob.size,
        downloadMs: Date.now() - downloadStartedAt,
        firstByteMs: firstByteAt !== null ? firstByteAt - downloadStartedAt : null,
        realtimeRatio:
          analysis && wallSeconds > 0 ? (analysis.framesFed() * analysis.frameSeconds()) / wallSeconds : null,
        lookAhead,
        analysis,
      });
    } catch (error) {
      dropStream(stream);
      analysis?.stop('download interrupted');
      postToContentScript('SYNTHESIZE_REQUEST_FAILED', requestId, {
        error: `Audio download interrupted: ${String(error)}`,
        aborted: isAbort(error),
      });
      throw error;
    }

    return silentResponse();
  };
  const work = download();
  // The download is no longer abortable-from-close once it has settled
  void work
    .finally(() => {
      if (inFlight.get(requestId) === abortIfDetached) inFlight.delete(requestId);
      backupRequestIds.delete(requestId);
    })
    .catch(() => {});
  // Whichever settles first answers ChatGPT; the other is still handled
  work.catch(() => {});
  callerGone.catch(() => {});
  return Promise.race([work, callerGone]);
};
window.fetch = wrappedFetch;

// ---- Backup Read aloud (1.8.0) --------------------------------------------
//
// When ChatGPT drops its own "Read aloud" control (it did on the web in
// Mar–Jun 2025 and again on 2026-12-08), the content script injects a backup
// button into the reply's toolbar. The isolated-world content script cannot
// call the page's fetch, so on a click it posts REQUEST_READ_ALOUD to us and
// we make the request ChatGPT's own button would have made — a GET to the
// fixed path /backend-api/synthesize — through our own wrapped window.fetch,
// so streaming, caching, pauses, the player and its controls all work exactly
// as for a native read-aloud.
//
// Security: this listener accepts the message only from the same channel the
// content script already uses (event.source === window AND the shared
// MESSAGE_SOURCE), so no other frame can send it. A page script in the main
// world could still forge it, but the worst it can achieve is "ChatGPT
// synthesizes one of the user's own replies in the user's own conversation" —
// acceptable. To keep even that from being abused, we (a) run only on
// chatgpt.com, (b) require message and conversation ids that look like real ids
// (so the request can never be steered to an arbitrary URL), (c) only ever hit
// the one fixed synthesize path with encoded params, and (d) rate-limit (one
// token/voice acquisition at a time, at most one request per second).
const AUTH_SESSION_PATH = '/api/auth/session';
const USER_SETTINGS_PATH = '/backend-api/settings/user';
// Message and conversation ids are hex-and-dash tokens (UUID-shaped), bounded in
// length. This validates the input and guarantees the value is URL-safe (L3).
const ID_PATTERN = /^[0-9a-f-]{8,64}$/i;
const BACKUP_MIN_INTERVAL_MS = 1000;

// The ChatGPT session token, kept in memory only — never persisted, never
// posted to the content script (privacy.md). Refreshed on a 401.
let cachedAccessToken: string | null = null;
// A session-token fetch already running, so concurrent callers (the token and
// the voice GET started together) share one request instead of racing (M3).
let tokenInFlight: Promise<string | null> | null = null;
// The user's chosen voice from their ChatGPT settings; undefined until fetched,
// then a string or null (null = use ChatGPT's default by omitting the param).
// Only a successful read is cached — a failure is retried next time (M2).
let cachedVoiceName: string | null | undefined = undefined;
// Negative infinity so the first request is never mistaken for a too-soon repeat.
let lastBackupRequestAt = Number.NEGATIVE_INFINITY;
// True only while acquiring the token and voice — NOT while the audio downloads,
// so a long clip never blocks a later backup click (B4/I1).
let backupTokenPhase = false;
// The current backup download's abort, so a newer backup request or a player
// close can cancel it (B4/I1/I2). Passed to the wrapped fetch as the caller
// signal, which it treats as a same-page Stop (it aborts the download).
let currentBackupAbort: AbortController | null = null;

// An absolute same-origin URL for one of ChatGPT's own endpoints.
function ownUrl(path: string): string {
  return new URL(path, window.location.origin).toString();
}

// The current page's access token, from ChatGPT's own session endpoint. Uses
// originalFetch (not our wrapped fetch) so it never enters the synthesize path.
async function fetchAccessToken(): Promise<string | null> {
  try {
    const response = await originalFetch(ownUrl(AUTH_SESSION_PATH), {
      credentials: 'same-origin',
      redirect: 'error',
    });
    if (!response.ok) return null;
    const data = (await response.json()) as { accessToken?: unknown };
    return typeof data.accessToken === 'string' && data.accessToken ? data.accessToken : null;
  } catch {
    return null;
  }
}

async function getAccessToken(forceRefresh = false): Promise<string | null> {
  if (forceRefresh) {
    cachedAccessToken = null;
    tokenInFlight = null;
  }
  if (cachedAccessToken) return cachedAccessToken;
  if (!tokenInFlight) tokenInFlight = fetchAccessToken();
  const token = await tokenInFlight;
  tokenInFlight = null;
  cachedAccessToken = token;
  return token;
}

// The user's chosen voice, cached for the session once read successfully. The
// settings endpoint needs the bearer token (401 without it, M2); the value is
// nested at settings.voice_name (older builds put it at the top level). A
// failure is NOT cached, so it is retried on the next backup click.
async function getVoiceName(): Promise<string | null> {
  if (cachedVoiceName !== undefined) return cachedVoiceName;
  const token = await getAccessToken();
  if (!token) return null; // no auth yet: don't cache, retry next time
  try {
    const response = await originalFetch(ownUrl(USER_SETTINGS_PATH), {
      headers: { Authorization: `Bearer ${token}` },
      credentials: 'same-origin',
      redirect: 'error',
    });
    if (!response.ok) return null; // don't cache a failure
    const data = (await response.json()) as { voice_name?: unknown; settings?: { voice_name?: unknown } };
    const value = data.settings?.voice_name ?? data.voice_name;
    cachedVoiceName = typeof value === 'string' && value ? value : null;
    return cachedVoiceName;
  } catch {
    return null; // don't cache a failure
  }
}

// Exactly the request ChatGPT's own Read aloud makes: the fixed synthesize path
// with encoded params. Only ids that passed ID_PATTERN reach here.
function buildSynthesizeUrl(messageId: string, conversationId: string, voice: string | null): string {
  const url = new URL(SYNTHESIZE_PATH, window.location.origin);
  url.searchParams.set('message_id', messageId);
  url.searchParams.set('conversation_id', conversationId);
  if (voice) url.searchParams.set('voice', voice);
  url.searchParams.set('format', 'aac');
  return url.toString();
}

// Tell the player a backup read-aloud could not start (no session, logged out),
// so it shows an error instead of silently doing nothing (M4). Synthesize-level
// failures (403, HTML, non-audio) already post FAILED from the wrapped fetch.
function postBackupFailure(reason: string): void {
  const requestId = `ra-${++requestCounter}`;
  latestRequestId = requestId;
  postToContentScript('SYNTHESIZE_REQUEST_INTERCEPTED', requestId, { fromClick: true });
  postToContentScript('SYNTHESIZE_REQUEST_FAILED', requestId, { error: reason });
}

// Acknowledge a backup click we can't act on yet (one is already acquiring the
// session token) by showing the player its loading state, instead of dropping
// the click silently. The in-flight request's own INTERCEPTED/COMPLETED (a newer
// id) supersedes this moments later.
function postBackupLoading(): void {
  const requestId = `ra-${++requestCounter}`;
  latestRequestId = requestId;
  postToContentScript('SYNTHESIZE_REQUEST_INTERCEPTED', requestId, { fromClick: true });
}

// One synthesize request through OUR wrapped fetch (wrappedFetch, not
// window.fetch — L1), so the whole player pipeline runs and the token can never
// reach a script that replaced window.fetch. The abort signal lets a newer
// request or a player close cancel the download. Returns the HTTP status (0 on a
// thrown/aborted request).
async function requestSynthesize(url: string, token: string, signal: AbortSignal): Promise<number> {
  try {
    originatingBackup = true; // the wrapped fetch stamps this request as a backup
    const response = await wrappedFetch.call(window, url, {
      headers: { Authorization: `Bearer ${token}` },
      credentials: 'same-origin',
      redirect: 'error',
      signal,
    });
    return response.status;
  } catch {
    return 0;
  }
}

async function handleBackupReadAloud(messageId: unknown, conversationId: unknown): Promise<void> {
  // Only on chatgpt.com (the only origin this script is injected on, but
  // belt-and-suspenders), and only for id-shaped values.
  if (window.location.origin !== 'https://chatgpt.com') return;
  if (typeof messageId !== 'string' || typeof conversationId !== 'string') return;
  if (!ID_PATTERN.test(messageId) || !ID_PATTERN.test(conversationId)) return;
  // Rate limit: at most one request a second, and only one token/voice
  // acquisition at a time (the download itself is NOT latched, B4).
  const now = Date.now();
  // Another backup click is already acquiring the token: show the player a
  // loading state rather than dropping this click silently (feedback, not drop).
  if (backupTokenPhase) {
    postBackupLoading();
    return;
  }
  if (now - lastBackupRequestAt < BACKUP_MIN_INTERVAL_MS) return;
  lastBackupRequestAt = now;
  // The backup button is the click source, so mark this reply as just-clicked
  // (the player's fromClick logic binds the player, seek map and Autoplay to it
  // exactly as for a native click).
  lastMessageClick = { messageId, at: Date.now() };

  // We already hold this reply's audio: replay it instead of re-requesting (L5).
  if (audioCache.has(messageId)) {
    replayFromCache(messageId);
    return;
  }

  // Acquire the token and voice together; this phase is latched so a second
  // click can't start a duplicate acquisition.
  backupTokenPhase = true;
  let token: string | null;
  let voice: string | null;
  try {
    [token, voice] = await Promise.all([getAccessToken(), getVoiceName()]);
  } finally {
    backupTokenPhase = false;
  }
  if (!token) {
    warn('backup Read aloud: no ChatGPT session token available');
    postBackupFailure('No ChatGPT session');
    return;
  }

  // Supersede any still-running backup download, then make the request.
  currentBackupAbort?.abort();
  currentBackupAbort = new AbortController();
  // Re-stamp the click right before the request, in case acquiring the token
  // took longer than the click-to-request window (M3).
  lastMessageClick = { messageId, at: Date.now() };
  const status = await requestSynthesize(buildSynthesizeUrl(messageId, conversationId, voice), token, currentBackupAbort.signal);
  // A 401 means the cached token expired: refresh the token (and re-read the
  // voice, which may have been read under the stale session), then retry once.
  if (status === 401) {
    const fresh = await getAccessToken(true);
    if (!fresh) {
      postBackupFailure('No ChatGPT session');
      return;
    }
    cachedVoiceName = undefined; // re-read the voice with the refreshed session
    const freshVoice = await getVoiceName();
    currentBackupAbort?.abort();
    currentBackupAbort = new AbortController();
    lastMessageClick = { messageId, at: Date.now() };
    await requestSynthesize(buildSynthesizeUrl(messageId, conversationId, freshVoice), fresh, currentBackupAbort.signal);
  }
}

window.addEventListener('message', (event: MessageEvent) => {
  if (event.source !== window || event.data?.source !== MESSAGE_SOURCE) return;
  if (event.data.type !== 'REQUEST_READ_ALOUD') return;
  void handleBackupReadAloud(event.data.messageId, event.data.conversationId);
});

export {};
