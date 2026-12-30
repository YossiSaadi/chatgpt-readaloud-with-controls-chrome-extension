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
const PLAYER_ID = 'custom-chatgpt-audio-player'; // the player's own element (src/index.ts)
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

// The extension's version, put here by the build (vite.config.ts): this script
// runs in the page's world and cannot ask chrome.runtime for it.
declare const __EXTENSION_VERSION__: string | undefined;

// Why a read-aloud did not play, as a fixed code. The player maps the code to
// its own translated sentence, so no text from the page or the network ever
// reaches the player's DOM.
type FailureReason = 'error' | 'offline' | 'rate-limited' | 'empty';

// An error's class name ("TypeError", "AbortError", "TimeoutError"), or
// "error" for anything that is not a plain name: an abort reason is whatever
// the page passed, so nothing else of it is ever printed.
function errorName(error: unknown): string {
  const name = (error as { name?: unknown } | null)?.name;
  return typeof name === 'string' && /^[A-Za-z]{1,40}$/.test(name) ? name : 'error';
}

function isOffline(): boolean {
  try {
    return typeof navigator !== 'undefined' && navigator.onLine === false;
  } catch {
    return false;
  }
}

// One line, always on, for each read-aloud that failed or was cancelled, so
// a user who reports "it cut out" has something to copy (RT-100): where it got
// to, the HTTP status, the cause, how long it ran, how many bytes arrived, and
// the version. Fixed words and numbers only: never an id, a URL, the reply's
// text or a title. Local console only: nothing is sent anywhere.
function reportOutcome(
  outcome: 'failed' | 'cancelled',
  details: {
    stage: 'request' | 'response' | 'download' | 'replay' | 'playback';
    status?: number;
    cause: string;
    seconds?: number;
    bytes?: number;
  },
): void {
  const parts = [`stage=${details.stage}`];
  if (details.status !== undefined) parts.push(`status=${details.status}`);
  parts.push(`cause=${details.cause}`);
  if (details.seconds !== undefined) parts.push(`after=${details.seconds.toFixed(1)}s`);
  if (details.bytes !== undefined) parts.push(`bytes=${details.bytes}`);
  if (typeof __EXTENSION_VERSION__ === 'string') parts.push(`v${__EXTENSION_VERSION__}`);
  warn(`read-aloud ${outcome}: ${parts.join(' ')}`);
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
// ChatGPT plays a response as soon as it has it; a play() later than this is
// not taken for that response's playback (RT-102)
const SILENT_PLAY_WINDOW_MS = 1000;
// How long Chrome says the silent clip is (5 frames of 1024 samples at 24 kHz;
// measured 0.2133 s through MediaSource and from a Blob), and how far off a
// clip may be and still be taken for it (RT-108)
const SILENT_SECONDS = 0.2133;
const SILENT_SECONDS_TOLERANCE = 0.01;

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
// Messages whose clip was dropped: to stay under the memory cap, or because it
// would not play (RT-99). ChatGPT can only replay its silent copy of these, so
// the player says to reload instead.
const evicted = new Set<string>();
// The saved message the user last clicked inside, until ChatGPT plays audio,
// a request goes out, or the window expires
let armed: { messageId: string; at: number } | null = null;
// The read-aloud the user wants to hear now; null after they closed the player
let latestRequestId: string | null = null;
// When each silent response was handed to ChatGPT that it has not played yet.
// ChatGPT plays what it is handed, so the next page play() is that playback,
// not a replay from memory (RT-102).
const silentDue: number[] = [];
// When a silent response was last handed to ChatGPT (null: never, so nothing
// the page plays can be a copy of it), and when the user's last click was on
// a button or menu item of the page (null: it was on something else). Together
// they tell a replay from memory that we failed to recognise from everything
// else the page plays (RT-108).
let lastSilentAt: number | null = null;
let lastControlClickAt: number | null = null;
let warnedSilentReplay = false;

// Where to pick a reply up again after its read-aloud failed partway. The
// player decides the place and when to forget it (RESUME_PLACE, below); this
// script only knows which reply the request it names was for. Memory only.
let lastSynthesize: { requestId: string; messageId: string } | null = null;
let resumePlace: { messageId: string; page: string; time: number } | null = null;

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

// A clip that would not play is no use for a replay: forget it. ChatGPT still
// holds our silent copy of it, so the next click on that reply is answered
// with "reload the page" instead of the same broken clip, or silence (RT-99).
function dropUnplayable(messageId: string | null, cause: string): void {
  reportOutcome('failed', { stage: 'playback', cause });
  if (!messageId) return;
  const clip = audioCache.get(messageId);
  if (clip) {
    audioCache.delete(messageId);
    cachedBytes -= clip.size;
  }
  evicted.add(messageId);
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

// Whether an element sits in a part of the page that is not shown at all
// (display:none on it or around it). ChatGPT keeps recently opened chats in the
// page this way, so "still in the page" does not mean "in the open chat"
// (RT-161). Only display:none counts: scrolled away, folded or transparent is
// still shown. Must match src/index.ts
function inHiddenPart(element: Element): boolean {
  if (element.checkVisibility?.()) return false; // the common case, and cheap
  for (let node: Element | null = element; node; node = node.parentElement) {
    if (getComputedStyle(node).display === 'none') return true;
  }
  return false;
}

// The message container holding this id, if it is still in the DOM. On a
// chat switch ChatGPT removes the old chat's nodes or keeps them hidden, so a
// reply that is missing or hidden tells a switch from a same-page Stop.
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

// The player's saved volume, mute and speed (src/index.ts keeps them in the
// page's localStorage, which this script shares). The player applies them
// when it attaches, but playback starts here, a moment earlier: without this
// a clip's first instant plays at full volume, unmuted, at 1x (RT-115).
// Same key and same checks as loadPrefs in src/index.ts.
const PREFS_STORAGE_KEY = 'chatgpt-read-aloud-controls:prefs';
const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3];
function applySavedSettings(audio: HTMLAudioElement): void {
  try {
    const saved = JSON.parse(localStorage.getItem(PREFS_STORAGE_KEY) || '{}') as Record<string, unknown>;
    if (typeof saved.volume === 'number' && saved.volume >= 0 && saved.volume <= 1) audio.volume = saved.volume;
    if (typeof saved.muted === 'boolean') audio.muted = saved.muted;
    if (SPEEDS.includes(saved.speed as number)) {
      // (the default too: loading a source sets the speed back to it)
      audio.defaultPlaybackRate = saved.speed as number;
      audio.playbackRate = saved.speed as number;
    }
  } catch {
    // unavailable or corrupt: the element's own defaults
  }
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
//
// Very long clips (RT-101, RT-89). Chrome's SourceBuffer holds a bounded
// amount of audio (measured in Chrome 160: about 10.5 MB of AAC at ChatGPT's
// bitrate, some 14 minutes). Past that it frees audio behind the playhead by
// itself, and when there is not enough behind the playhead, appendBuffer
// throws QuotaExceededError. So the stream keeps every piece it was given and
// treats the SourceBuffer as a window onto them:
// - a full buffer is not a failure: the piece stays queued and goes in once
//   played audio has been freed, a margin behind the playhead being kept for
//   rewinds. This is driven by the element's own events (timeupdate,
//   seeking), never by a timer, so it works in a hidden or throttled tab.
// - when the playhead lands outside what is buffered (a seek back into freed
//   audio, or ahead of the window), the buffer is emptied and filled again
//   from the frame at that time. Every ADTS frame is 1024 samples, so frame
//   n starts at n × 1024 / sampleRate, and timestampOffset puts it exactly
//   there. That assumption is checked on every append; if it ever fails the
//   stream never places audio by time and falls back to the full clip.
// - the stream is ended only once the clip's last frame is buffered. Until
//   then the duration is set by hand, so it is exact from the moment the
//   download completes.
const STREAM_TYPE = 'audio/aac';
// An ADTS frame is a few hundred bytes; this much without one means the
// stream isn't ADTS
const MAX_UNFRAMED_BYTES = 64 * 1024;
// Audio is fed to MediaSource in pieces no larger than a network chunk
// usually is: once the SourceBuffer is full, a piece this small fits as soon
// as a few seconds of played audio have been freed. (A replay hands over the
// whole clip at once.)
const STREAM_PIECE_BYTES = 64 * 1024;
// How much audio is kept behind the playhead, so a few rewinds
// stay instant: played audio this close is not freed, and a run placed by
// time starts this long before its target. And the least worth freeing in one
// go. Both shrink for a SourceBuffer that holds very little.
const KEEP_BEHIND_SECONDS = 60;
const MIN_FREE_SECONDS = 10;
// How far the buffered end may be from frames × frame seconds (the same
// allowance as the live analysis's timeline canary)
const TIMELINE_SLACK_FRAMES = 1.5;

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
  // Queues whole ADTS frames for playback (`frames` of them); false once
  // streaming has failed or stopped. The stream keeps the bytes for as long as
  // it plays, without copying them, so freed audio can be buffered again.
  // The caller must not change them afterwards.
  append(bytes: Uint8Array, frames: number): boolean;
  // Give up streaming; the full clip plays once downloaded
  abandon(reason: string): void;
  // The download broke off and no more audio is coming: what is already
  // buffered keeps playing. False when there is nothing to play (RT-96).
  keepBuffered(): boolean;
  // The download is complete: end the stream (or, if it failed, switch the
  // element to the full clip at the same position)
  finish(blob: Blob): void;
}

// onBufferedUpdate (fresh network streams only) is called after each append is
// parsed by MediaSource, with the number of the frame the buffered audio now
// runs up to and the SourceBuffer's buffered end — the inputs to the live
// analysis's timeline canary (same pipeline, so they must agree within a frame).
// onUnplayable is called when the element reports a media error with nothing
// left to fall back to (the full clip itself would not play).
//
// resumeAt (seconds): the reply's last read-aloud failed partway and this is
// where the listener was. The playhead is put there before playback is
// started, so the element waits for that audio to arrive instead of playing
// the beginning first: nothing is heard twice, and the player (which attaches
// as usual) shows its "Buffering…" status with the position, and stays
// usable, so pause, a skip back or Home work meanwhile and the user's own
// seek wins. Audio keeps arriving in order from the start, as always.
function startStream(
  requestId: string,
  onBufferedUpdate?: (appendedFrames: number, bufferedEnd: number | null) => void,
  onUnplayable?: (cause: string) => void,
  resumeAt: number | null = null,
): ClipStream {
  const audio = createAudioElement(requestId);
  audio.dataset.streaming = 'true';
  const source = new MediaSource();
  audio.src = URL.createObjectURL(source);
  let buffer: SourceBuffer | null = null;
  let failed = false;
  let started = false;
  let ending = false;
  let cutShort = false; // the download broke off: there will be no full clip
  let onFullClip = false; // the element now plays the downloaded clip, not the stream
  let fullClip: string | null = null; // the downloaded clip's URL, once finished
  // Every piece given to append(), in order: `start` is the number of its
  // first frame in the clip
  const pieces: { bytes: Uint8Array; frames: number; start: number }[] = [];
  let frameCount = 0; // whole frames received so far
  let frameSeconds = 0; // one frame (1024 samples), from the first frame's header
  // The run of audio being buffered: it was started for a playhead in frame
  // `aim` (-1 once the playhead has been inside it), and the next append is
  // pieces[next] less its first `skip` frames
  let aim = 0;
  let next = 0;
  let skip = 0;
  let anchor: number | null = null; // frame the next append must be placed at by time
  let parsing = 0; // frames of the append MediaSource is parsing
  let exact = true; // frames have landed where frame seconds says, so far
  // Seconds of audio the SourceBuffer takes, known once it has been full: an
  // append was refused, or Chrome freed played audio by itself to take one
  let capacity = Infinity;
  // Resuming, and the playhead has not been inside buffered audio yet
  let resumePending = resumeAt !== null;
  // The download is complete and the clip ends before the playhead: the new
  // clip is shorter than the place was (another voice, other wording). Play
  // it from its start. Left where it is, ending the stream would end the
  // element at once, with nothing heard, as if the reply had been read.
  const settleResume = (): void => {
    if (!resumePending || !ending) return;
    const at = started ? audio.currentTime || 0 : (resumeAt as number);
    if (frameSeconds > 0 && Math.floor(at / frameSeconds) < frameCount) return;
    resumed();
    delete audio.dataset.resumed;
    if (started) audio.currentTime = 0;
  };
  // While the stream is open the browser lets the playhead go no further
  // than the audio buffered so far, so a place ahead of it would be pulled
  // back and play from too early. The seekable range is widened to the place
  // for as long as the playhead waits there (the clip's length is untouched).
  const holdPlace = (place: number): boolean => {
    try {
      source.setLiveSeekableRange(0, place);
    } catch {
      return false; // a browser without it: from the start
    }
    audio.currentTime = place;
    if (Math.abs((audio.currentTime || 0) - place) < 0.01) return true;
    audio.currentTime = 0; // never from wherever the browser put it instead
    return false;
  };
  // The wait at the place is over, one way or another
  const resumed = (): void => {
    if (!resumePending) return;
    resumePending = false;
    try {
      if (source.readyState === 'open') source.clearLiveSeekableRange();
    } catch {
      // nothing depends on it
    }
  };
  // The buffered range our appends extend. There is normally one range; if
  // Chrome ever leaves more, ours is the last.
  const run = (): { start: number; end: number } | null => {
    try {
      const ranges = buffer?.buffered;
      if (ranges && ranges.length > 0) return { start: ranges.start(ranges.length - 1), end: ranges.end(ranges.length - 1) };
    } catch {
      // no buffered info available
    }
    return null;
  };
  // The number of the frame the next append starts with
  const cursor = (): number => (next < pieces.length ? pieces[next].start + skip : frameCount);
  // Start a new run at `frame`: the next append is the piece holding it
  const startRunAt = (frame: number): void => {
    let low = 0;
    let high = pieces.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (pieces[middle].start <= frame) low = middle;
      else high = middle - 1;
    }
    next = low;
    skip = frame - pieces[low].start;
    anchor = frame;
  };
  // The buffered run must end where the frame count says; if it does not,
  // audio is never placed by time. Only meaningful while no append is being
  // parsed. Returns the buffered end.
  const checkTimeline = (): number | null => {
    const end = run()?.end ?? null;
    if (end === null || Math.abs(end - cursor() * frameSeconds) > TIMELINE_SLACK_FRAMES * frameSeconds) exact = false;
    return end;
  };
  // A piece without its first `frames` frames
  const after = (bytes: Uint8Array, frames: number): Uint8Array => {
    let at = 0;
    for (let i = 0; i < frames; i++) at += ((bytes[at + 3] & 0x03) << 11) | (bytes[at + 4] << 3) | (bytes[at + 5] >> 5);
    return bytes.subarray(at);
  };

  // Same element, so the player stays bound: play the full clip from where
  // the stream was, at the same speed
  const playFullClip = (url: string): void => {
    // (a resumed clip that never started is still due at its place)
    const resuming = resumePending;
    const at = resuming && !started ? (resumeAt as number) : audio.currentTime || 0;
    resumePending = false;
    // Not started: the player has not attached, so the saved settings are ours to apply
    if (!started) applySavedSettings(audio);
    const rate = audio.playbackRate;
    const wasPlaying = started && !audio.paused;
    onFullClip = true;
    URL.revokeObjectURL(audio.src);
    audio.src = url;
    // Chrome estimates an ADTS Blob's timeline from its bitrate (~9% off), so
    // the player turns off the seek map and phrase snapping for this clip too
    // (RT-89, fresh clips).
    audio.dataset.approximate = 'true';
    audio.addEventListener(
      'loadedmetadata',
      () => {
        // A place past the end of this clip: from its start (see settleResume)
        const past = resuming && !(at < audio.duration);
        audio.currentTime = past ? 0 : at;
        if (past) delete audio.dataset.resumed;
        else if (resuming) audio.dataset.resumed = 'true';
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
    pieces.length = 0; // nothing will be buffered again
    // After a broken download there is no full clip to switch to: the player
    // shows the error (RT-96)
    if (cutShort) {
      delete audio.dataset.arrived; // freed audio cannot come back now
      return;
    }
    // Closed, replaced or dropped: nothing plays instead
    if (!ours()) return;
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
  const isQuota = (error: unknown): boolean => (error as { name?: string } | null)?.name === 'QuotaExceededError';
  const pump = (): void => {
    if (failed) return;
    if (!ours()) {
      pieces.length = 0; // closed or replaced: stop, and let go of the audio
      return;
    }
    if (!buffer || buffer.updating) return;
    const at = audio.currentTime || 0;
    let held = run();
    const inRun = !!held && at >= held.start - 0.001 && at <= held.end;
    const behind = Math.min(KEEP_BEHIND_SECONDS, capacity / 4);
    // The playhead is outside the buffered run, on audio we hold (a seek back
    // into freed audio, or ahead of the window): buffer around it instead,
    // once per place the playhead stops at. Audio that has not arrived yet is
    // simply waited for, in order.
    let playheadFrame = frameSeconds > 0 ? Math.floor(at / frameSeconds) : 0;
    // The very end of a complete clip (the End key) is one past its last
    // frame, or not, by rounding: it calls for the last one (RT-128)
    if (ending) playheadFrame = Math.min(playheadFrame, frameCount - 1);
    // The playhead has left the place the run was started for, if only for
    // audio that has not arrived: a return there is a new place (RT-128)
    if (playheadFrame !== aim) aim = -1;
    if (inRun) {
      aim = -1;
      resumed(); // the audio reached the place, or the user moved into what has arrived
    } else if (playheadFrame < frameCount && playheadFrame !== aim) {
      if (!exact) {
        // Frames cannot be placed by time. Ahead of the run they still arrive
        // in order; freed audio behind it is gone.
        if (held && at < held.start) fail('freed audio cannot be buffered again');
      } else {
        aim = playheadFrame;
        startRunAt(Math.max(0, Math.floor((at - behind) / frameSeconds)));
        if (held) {
          try {
            buffer.remove(0, Infinity);
          } catch (error) {
            fail(String(error));
          }
          return; // continues on updateend
        }
      }
      if (failed) return;
    }
    const piece = pieces[next];
    if (!piece) {
      // Everything received is buffered up to the clip's last frame
      if (ending && source.readyState === 'open') {
        try {
          source.endOfStream();
        } catch (error) {
          fail(String(error));
        }
      }
      return;
    }
    const frames = piece.frames - skip;
    if (held && anchor === null && held.end - held.start + frames * frameSeconds > capacity + 0.001) {
      // No room. Free the oldest played audio, only as much as is needed and
      // never the margin behind the playhead; otherwise wait for playback to
      // move on (the next timeupdate). A playhead waiting ahead of the run (a
      // resume far into the clip) lets the run move on toward it, so the
      // player keeps seeing audio arrive (RT-128).
      const keepFrom = at - behind;
      const worthFreeing = Math.max(frames * frameSeconds, Math.min(MIN_FREE_SECONDS, capacity / 4));
      try {
        if ((inRun || at > held.end) && keepFrom - held.start >= worthFreeing) {
          buffer.remove(0, held.start + worthFreeing);
        } else if (ending && source.readyState === 'open' && !(Math.abs(source.duration - frameCount * frameSeconds) < 0.001)) {
          // The download is complete but its end is not buffered, so the
          // stream cannot be ended yet: say how long the clip is
          source.duration = frameCount * frameSeconds;
        }
      } catch (error) {
        fail(String(error));
      }
      return;
    }
    try {
      if (anchor !== null) {
        try {
          buffer.abort(); // a clean parser for the new run
        } catch {
          // not open (an ended stream reopens on the next line)
        }
        buffer.timestampOffset = anchor * frameSeconds;
      }
      buffer.appendBuffer((skip ? after(piece.bytes, skip) : piece.bytes) as Uint8Array<ArrayBuffer>);
      // Chrome frees played audio by itself, at once, when that makes room
      // for an append (a download no faster than playback never sees a
      // refused append). The buffer is full all the same: from here on the
      // margin behind the playhead is ours to keep.
      const now = held && anchor === null ? run() : null;
      if (held && now && now.start > held.start + frameSeconds) {
        capacity = Math.min(capacity, now.end - now.start + frames * frameSeconds);
        debugLog('the SourceBuffer is full (Chrome freed played audio)', { seconds: capacity });
      }
    } catch (error) {
      held = run();
      // Full: not a failure while played audio can still make room (RT-101).
      // Only for a clip whose frames land where expected, and only when
      // something is buffered: a piece that does not fit an empty buffer
      // never will.
      // (No append is being parsed here, so the timeline can be checked.)
      const full = isQuota(error) && anchor === null;
      if (full && held) checkTimeline();
      if (!full || !held || !exact) {
        fail(String(error));
        return;
      }
      capacity = Math.min(capacity, held.end - held.start);
      debugLog('the SourceBuffer is full', { seconds: capacity });
      pump(); // frees played audio now if it can
      return;
    }
    anchor = null;
    parsing = frames;
    next++;
    skip = 0;
  };

  // An exception in one of the stream's own event handlers would leave the
  // clip stuck where it is: hand over to the full clip instead (RT-119)
  const guarded = (step: () => void) => (): void => {
    try {
      step();
    } catch (error) {
      fail(String(error));
    }
  };
  source.addEventListener(
    'sourceopen',
    () => {
      try {
        buffer = source.addSourceBuffer(STREAM_TYPE);
        buffer.mode = 'sequence';
        buffer.addEventListener('updateend', guarded(() => {
          if (!started && ours()) {
            started = true;
            setNeutralMediaTitle();
            applySavedSettings(audio); // before the first sound (RT-115)
            // Resume: the playhead goes to the place before anything plays
            settleResume(); // (a short clip may already be complete)
            if (resumePending && frameSeconds > 0 && holdPlace(resumeAt as number)) audio.dataset.resumed = 'true';
            else resumed();
            nativePlay.call(audio).catch(() => {});
            // A short clip may finish downloading first: then COMPLETED
            // already bound the player
            if (!ending) postToContentScript('SYNTHESIZE_REQUEST_STREAMING', requestId);
          }
          // An append just parsed: the buffered run must now end where the
          // frame count says. The live analysis's timeline canary checks the
          // same thing, on the same clock as playback. Chrome clears
          // `updating` before it delivers updateend, so with a fast download
          // the next append can already be under way; its frames are counted
          // but not buffered yet, and the check waits for its updateend.
          if (parsing > 0 && !buffer?.updating) {
            parsing = 0;
            const end = checkTimeline();
            // The live analysis must never throw into playback's updateend.
            try {
              onBufferedUpdate?.(cursor(), end);
            } catch {
              // analysis is best-effort; never let it disturb the stream
            }
          }
          pump();
        }));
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
    if (!audio.getAttribute('src')) return;
    // The full clip itself would not play: nothing is left to fall back to
    if (onFullClip) onUnplayable?.(`media-error-${audio.error?.code ?? 0}`);
    else fail(`media error ${audio.error?.code ?? ''}`);
  });
  // Playback moving on, or a seek, is what makes room in a full SourceBuffer
  // or calls for other audio to be buffered. These come from the media
  // pipeline, not from timers, so they keep coming in a hidden tab. (pause
  // and emptied only let a closed or replaced stream let go of its audio.)
  for (const type of ['timeupdate', 'seeking', 'waiting', 'pause', 'emptied']) audio.addEventListener(type, guarded(pump));

  return {
    audio,
    abandon: fail,
    keepBuffered() {
      if (failed || !started || !ours()) return false;
      // No finish() will follow, so the stream is never ended: the element
      // stalls where the audio runs out instead of firing "ended", which
      // Autoplay would take for the reply having been read to its end.
      cutShort = true;
      // How much arrived, in seconds: the SourceBuffer may hold only a part
      // of it, and the rest is still played from here (RT-129)
      if (exact && frameSeconds > 0) audio.dataset.arrived = String(frameCount * frameSeconds);
      return true;
    },
    append(bytes, frames) {
      if (failed || !ours()) {
        pieces.length = 0;
        return false;
      }
      if (frameCount === 0) {
        const rate = ADTS_SAMPLE_RATES[(bytes[2] >> 2) & 15];
        if (rate) frameSeconds = 1024 / rate;
        else exact = false; // no rate we know: audio is never placed by time
      }
      if (bytes.length <= STREAM_PIECE_BYTES) {
        pieces.push({ bytes, frames, start: frameCount });
        frameCount += frames;
      } else {
        // (an ADTS frame is at most 8 KB, so every piece holds whole frames)
        for (let at = 0; at < bytes.length; ) {
          const piece = wholeFrames(bytes.subarray(at, at + STREAM_PIECE_BYTES));
          if (piece.cut === 0) break;
          pieces.push({ bytes: bytes.subarray(at, at + piece.cut), frames: piece.frames, start: frameCount });
          frameCount += piece.frames;
          at += piece.cut;
        }
      }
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
        settleResume(); // before the stream can be ended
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

// Whether a downloaded clip (as its network chunks) holds any audio at all:
// some bytes, and for AAC at least one whole ADTS frame at its start (where the
// stream must begin, see MAX_UNFRAMED_BYTES). AAC behind an ID3 tag or in an
// MP4 container can't be streamed, but plays as a whole file, so it counts.
// Other audio types are only checked for being non-empty.
function holdsAudio(chunks: Uint8Array[], contentType: string): boolean {
  const size = chunks.reduce((total, chunk) => total + chunk.length, 0);
  if (size === 0) return false;
  if (!contentType.startsWith(STREAM_TYPE)) return true;
  const start = new Uint8Array(Math.min(size, MAX_UNFRAMED_BYTES));
  let at = 0;
  for (const chunk of chunks) {
    if (at >= start.length) break;
    start.set(chunk.subarray(0, start.length - at), at);
    at += chunk.length;
  }
  const text = (from: number, to: number): string => String.fromCharCode(...start.subarray(from, to));
  return wholeFrames(start).frames > 0 || text(0, 3) === 'ID3' || text(4, 8) === 'ftyp';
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
// startAt (seconds): where to start instead of 0:00, when the clip is long
// enough (a resumed reply, or a stream that broke and is replaced, RT-119).
// It is set as soon as the length is known, which is before anything plays.
function playBlob(
  requestId: string,
  blob: Blob,
  onUnplayable?: (cause: string) => void,
  startAt: { time: number; resumed: boolean } | null = null,
): void {
  const audio = createAudioElement(requestId);
  audio.src = URL.createObjectURL(blob);
  if (startAt) {
    audio.addEventListener(
      'loadedmetadata',
      () => {
        if (!(startAt.time < audio.duration)) return;
        audio.currentTime = startAt.time;
        if (startAt.resumed) audio.dataset.resumed = 'true';
      },
      { once: true },
    );
  }
  applySavedSettings(audio); // before the first sound (RT-115)
  // (an emptied src means the player was closed, not a decode failure)
  audio.addEventListener('error', () => {
    if (audio.getAttribute('src')) onUnplayable?.(`media-error-${audio.error?.code ?? 0}`);
  });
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
  resumePlace = null; // a saved clip is whole: it plays from 0:00
  const requestId = `ra-${++requestCounter}`;
  latestRequestId = requestId;
  postToContentScript('SYNTHESIZE_REQUEST_INTERCEPTED', requestId, { fromClick: true }); // armed by a click
  const onUnplayable = (cause: string): void => dropUnplayable(messageId, cause);
  // A clip we can't stream plays from a plain Blob instead. (A clip of any
  // length can be streamed: see "Very long clips" above. Up to 1.9.0 a replay
  // over 10 MB took this path too, with an approximate timeline, RT-89.)
  if (!canStream(blob.type)) {
    maybeWarnNoStream(blob.type);
    debugLog('replay from a blob', { bytes: blob.size, type: blob.type });
    playBlob(requestId, blob, onUnplayable);
    postToContentScript('SYNTHESIZE_REQUEST_COMPLETED', requestId, { statusCode: 200 });
    void reportPauses(requestId, blob);
    return;
  }
  const stream = startStream(requestId, undefined, onUnplayable);
  debugLog('replay through MediaSource', { bytes: blob.size, type: blob.type });
  void blob
    .arrayBuffer()
    .then((buffer) => {
      if (!stream.audio.isConnected) return; // closed or replaced meanwhile
      const bytes = new Uint8Array(buffer);
      const { cut, frames } = wholeFrames(bytes);
      // Whole frames only. The stream feeds MediaSource as much as it takes,
      // in small pieces, and keeps the rest queued.
      if (cut > 0) stream.append(bytes.subarray(0, cut), frames);
      else stream.abandon('no ADTS frames');
      stream.finish(blob);
      postToContentScript('SYNTHESIZE_REQUEST_COMPLETED', requestId, { statusCode: 200 });
      void reportPauses(requestId, blob);
    })
    .catch((error) => {
      dropStream(stream);
      warn(`could not replay the saved clip (${String(error)})`);
      reportOutcome('failed', { stage: 'replay', cause: errorName(error), bytes: blob.size });
      postToContentScript('SYNTHESIZE_REQUEST_FAILED', requestId, {
        error: `Audio replay failed: ${String(error)}`,
        reason: 'error' satisfies FailureReason,
        details: { stage: 'replay', cause: errorName(error), bytes: blob.size },
      });
    });
}

// CANCEL_PLAYBACK: the user closed the player while this request was still
// loading: its download is kept for replay but must not start playing. A page
// script could forge this message too, but it can only stop audio.
//
// RESUME_PLACE: the read-aloud the player names failed partway, and this is
// where the listener was (seconds); the next request for that same reply, in
// this chat, starts there. Without a time, the place is forgotten (Close, a
// chat change). Only the latest request can be named, and the reply is the
// one this script saw it ask for, so no id is ever taken from a message. A
// page script could forge this too, but it can only move where that reply's
// next read-aloud starts, never past its end (see startStream).
window.addEventListener('message', (event: MessageEvent) => {
  if (event.source !== window || event.data?.source !== MESSAGE_SOURCE) return;
  if (event.data.type === 'RESUME_PLACE') {
    const { requestId: failedId, time } = event.data;
    resumePlace =
      lastSynthesize && failedId === lastSynthesize.requestId && typeof time === 'number' && Number.isFinite(time) && time > 0
        ? { messageId: lastSynthesize.messageId, page: window.location.pathname, time }
        : null;
    return;
  }
  if (event.data.type !== 'CANCEL_PLAYBACK') return;
  const { requestId } = event.data;
  if (requestId === latestRequestId) latestRequestId = null;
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
    const control = (event.target as Element | null)?.closest?.('button, [role="menuitem"]');
    // (any other click, like arming, forgets the last one)
    lastControlClickAt = control && !control.closest(`#${PLAYER_ID}`) ? Date.now() : null;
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

// A silent response was just handed to ChatGPT, which will now play it
function expectSilentPlay(): void {
  lastSilentAt = Date.now();
  silentDue.push(lastSilentAt);
}

// Whether this play() is ChatGPT playing a silent response it was just handed
// (and if so, that response is no longer waited for)
function takeSilentPlay(now: number): boolean {
  while (silentDue.length && now - silentDue[0] > SILENT_PLAY_WINDOW_MS) silentDue.shift();
  return silentDue.shift() !== undefined;
}

// The page played audio that we did not answer. If it turns out to be a copy
// of our silent clip, ChatGPT replayed a read-aloud from memory and we missed
// it (it renamed its message-id attributes, or its play() came too late for
// the click), so the user hears nothing: say so (RT-108). To never take other
// audio for it, all of this must hold: we handed a silent clip out at least
// once; a page button or menu item was clicked since the last one was handed
// out, and recently; the clip is held as a blob (a copy of a response always
// is, a sound effect loaded from a URL never is); and it lasts exactly as long
// as ours.
function watchForSilentReplay(media: HTMLMediaElement, now: number): void {
  if (lastSilentAt === null || lastControlClickAt === null) return;
  if (lastControlClickAt <= lastSilentAt || now - lastControlClickAt > MENU_CLICK_WINDOW_MS) return;
  if (!(media.currentSrc || media.src || '').startsWith('blob:')) return;
  let checked = false;
  const check = (): void => {
    if (checked || !Number.isFinite(media.duration)) return;
    checked = true;
    if (Math.abs(media.duration - SILENT_SECONDS) <= SILENT_SECONDS_TOLERANCE) reportUnrecognisedReplay();
  };
  check();
  if (checked) return;
  // Its length is not known yet: look once more when it is
  media.addEventListener('loadedmetadata', check, { once: true, passive: true });
  media.addEventListener('ended', check, { once: true, passive: true });
}

function reportUnrecognisedReplay(): void {
  if (!warnedSilentReplay) {
    warnedSilentReplay = true;
    warn('ChatGPT replayed a read-aloud from memory that was not recognised, so only silence played (ChatGPT may have changed its page); reload the page to hear that reply');
  }
  // Never over a clip of ours that is playing or loading: the console line is
  // enough there
  if (document.getElementById(AUDIO_ELEMENT_ID) || inFlight.size > 0) return;
  reportEvicted();
}

// The page (not our own element) started playback
function pagePlays(media: HTMLMediaElement): void {
  const now = Date.now();
  // Skip video and live streams (voice mode uses srcObject)
  const clip = media.tagName === 'AUDIO' && !media.srcObject;
  // ChatGPT playing the silent clip we just returned: that is the response's
  // own playback, so it must not use up a click on another reply and replace
  // what is playing (RT-102). The click stays armed for a replay that follows.
  if (clip && takeSilentPlay(now)) return;
  let answered = false;
  if (armed) {
    const { messageId, at } = armed;
    armed = null; // one-shot, and before replaying so nothing re-enters
    if (clip && now - at <= ARM_WINDOW_MS) {
      answered = true;
      if (audioCache.has(messageId)) replayFromCache(messageId);
      else reportEvicted();
    }
  }
  if (clip && !answered) watchForSilentReplay(media, now);
}

// ChatGPT starting playback while armed means it is replaying its silent copy
// from memory (a fresh read-aloud would have sent a request, which disarms).
// Before the first click and the first read-aloud this costs three checks per
// play() call.
const nativePlay = HTMLMediaElement.prototype.play;
HTMLMediaElement.prototype.play = function (this: HTMLMediaElement): Promise<void> {
  if (this.id !== AUDIO_ELEMENT_ID && (armed || silentDue.length > 0 || lastSilentAt !== null)) {
    try {
      pagePlays(this);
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
window.fetch = async function (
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
  // A place is good for one request, for the reply it was left in, in the
  // chat it was left in. (If this request fails too, the player says again
  // where to resume.)
  const place = resumePlace;
  resumePlace = null;
  const resumeAt =
    place && place.messageId === messageId && place.page === window.location.pathname ? place.time : null;
  lastSynthesize = messageId ? { requestId, messageId } : null;
  // resumed: the player keeps its place until this one has played
  postToContentScript('SYNTHESIZE_REQUEST_INTERCEPTED', requestId, { fromClick: fromClick(messageId), resumed: resumeAt !== null });

  // Our download follows ChatGPT's request but not its cancel signal: when
  // the user switches chats, ChatGPT cancels it, yet the audio (already
  // playing while it streams in) keeps going, as it does once downloaded.
  // ChatGPT's own Stop on the same page still cancels it. ChatGPT always
  // gets the cancel it asked for.
  const callerSignal = init?.signal ?? (input instanceof Request ? input.signal : null);
  const ours = new AbortController();
  // Why we aborted our own download, for the console line: ChatGPT's Stop on
  // the same page, or the player closing after a chat switch
  let abortCause: 'stop' | 'closed' | null = null;
  const startPage = window.location.pathname;
  // The reply this clip belongs to, captured now while it is in the DOM.
  const clickedNode = messageNodeFor(messageId);
  const ourInit: RequestInit = { ...init, signal: ours.signal };
  const ourInput = input instanceof Request ? new Request(input, { signal: ours.signal }) : input;
  const callerGone = new Promise<never>((_, reject) => {
    if (!callerSignal) return;
    const onAbort = (): void => {
      // Treat it as a Stop (abort our download too) only when BOTH signals
      // agree: the URL is unchanged AND the reply is still shown. The
      // node is re-queried now, because React may have remounted it with the
      // same id. When in doubt we keep playing — relative to the old
      // URL-only rule this can only turn a Stop into a switch, never the
      // reverse (RT-86).
      const samePath = window.location.pathname === startPage;
      const node = clickedNode?.isConnected ? clickedNode : messageNodeFor(messageId);
      const replyHere = !clickedNode || (!!node && !inHiddenPart(node));
      const isStop = samePath && replyHere;
      if (isStop) {
        abortCause = 'stop';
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
      abortCause = 'closed';
      ours.abort(callerSignal.reason ?? new DOMException('The read-aloud was closed.', 'AbortError'));
    }
  };
  inFlight.set(requestId, abortIfDetached);

  const download = async (): Promise<Response> => {
    const downloadStartedAt = Date.now();
    let received = 0; // bytes of the body read so far
    // Once our own signal is aborted, whatever error comes out is that abort,
    // even when ChatGPT aborted with a reason of its own that is not an
    // AbortError (RT-110).
    const wasAborted = (error: unknown): boolean => isAbort(error) || ours.signal.aborted;
    // The one console line for this request, and what the player is told
    const failed = (
      stage: 'request' | 'response' | 'download',
      error: string,
      extra: { status?: number; cause: string; reason?: FailureReason; aborted?: boolean; buffered?: boolean },
    ): void => {
      const { status, cause, ...forPlayer } = extra;
      const seconds = Math.round((Date.now() - downloadStartedAt) / 100) / 10;
      reportOutcome(extra.aborted ? 'cancelled' : 'failed', {
        stage,
        status,
        cause: extra.aborted ? `${abortCause ?? 'abort'}/${cause}` : cause,
        seconds,
        bytes: received,
      });
      // details: what the console line above says, for the player's "Copy
      // details". Codes and numbers; the player checks each one again.
      const details = { stage, ...(status !== undefined ? { status } : {}), cause, seconds, bytes: received };
      postToContentScript('SYNTHESIZE_REQUEST_FAILED', requestId, { error, ...forPlayer, details });
    };
    let response: Response;
    try {
      response = await originalFetch.call(this, ourInput, ourInit);
    } catch (error) {
      const aborted = wasAborted(error);
      const offline = !aborted && isOffline();
      failed('request', `Audio request failed before downloading: ${String(error)}`, {
        cause: offline ? 'offline' : errorName(error),
        reason: aborted ? undefined : offline ? 'offline' : 'error',
        aborted,
      });
      throw error;
    }

    if (!response.ok || !response.body) {
      failed('response', `HTTP ${response.status}`, {
        status: response.status,
        cause: response.ok ? 'no-body' : 'http',
        reason: response.status === 429 ? 'rate-limited' : 'error',
      });
      return response;
    }

    // Only substitute the silent clip for a genuine audio response — anything
    // else passes through untouched so ChatGPT's own handling is never broken
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    if (!contentType.startsWith('audio/')) {
      failed('response', `Unexpected content-type: ${contentType || '(none)'}`, {
        status: response.status,
        cause: 'not-audio',
        reason: 'error',
      });
      return response;
    }

    let stream = null as ClipStream | null;
    let analysis: PauseAnalysis | null = null;
    // An exception in our own playback code is not a failed download (RT-119).
    // Each step of ours runs through here: if one throws, the download goes
    // on, ChatGPT still gets its answer, and the clip plays from the full
    // download instead. One console line, with the error's name only.
    let setupBroke = false;
    const ourOwn = (step: () => void): boolean => {
      try {
        step();
        return true;
      } catch (error) {
        if (!setupBroke) warn(`playback setup failed (${errorName(error)}); playing the downloaded clip instead`);
        setupBroke = true;
        return false;
      }
    };
    const unplayable = (cause: string): void => dropUnplayable(messageId, cause);
    let downloaded = false; // the whole response arrived, and holds audio
    let announced = false; // the player was told the clip is complete
    // Per-clip diagnostics for the debug console (gathered only when debug is on)
    const contentLength = Number(response.headers.get('content-length')) || null;
    const lookAhead: { at: string; seconds: number }[] = [];
    let firstByteAt: number | null = null;
    let lastByteAt = downloadStartedAt;
    const LOOKAHEAD_SAMPLE_MS = 2000; // sample look-ahead every ~2 s of download
    // Set when the response turns out to hold no audio (RT-99)
    let emptyAudio = false;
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
        ourOwn(() => {
          stream = startStream(
            requestId,
            (frames, bufferedSeconds) => liveAnalysis?.onBufferedUpdate(frames, bufferedSeconds),
            unplayable,
            resumeAt,
          );
        });
        const chunks: Uint8Array[] = []; // the saved clip, in order
        const reader = response.body.getReader();
        let carry: Uint8Array = new Uint8Array(0);
        let streaming = stream !== null;
        if (!streaming) analysis?.stop('streaming stopped');
        let lastSampleAt = downloadStartedAt;
        let framed = false; // at least one whole ADTS frame arrived
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          received += value.length;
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
          if (!streaming) {
            chunks.push(value);
            continue;
          }
          const bytes = new Uint8Array(carry.length + value.length);
          bytes.set(carry);
          bytes.set(value, carry.length);
          const { cut, frames } = wholeFrames(bytes);
          carry = bytes.subarray(cut);
          if (cut > 0) {
            framed = true;
            // The stream keeps these bytes for as long as the clip plays (see
            // "Very long clips"), and the saved clip is made of the same
            // arrays, so a long clip is held in memory once, not twice.
            const whole = bytes.subarray(0, cut);
            chunks.push(whole);
            const live = stream as ClipStream;
            if (!ourOwn(() => (streaming = live.append(whole, frames)))) {
              streaming = false;
              ourOwn(() => live.abandon('playback setup error')); // the full clip takes over on completion
            }
            if (streaming) analysis?.feed(whole);
            else analysis?.stop('streaming stopped');
          }
          // Not ADTS after all: stop trying (the full clip plays once downloaded)
          else if (carry.length > MAX_UNFRAMED_BYTES) {
            ourOwn(() => stream?.abandon('no ADTS frames'));
            analysis?.stop('no ADTS frames');
            streaming = false;
          }
          // From here on the saved clip takes the network's chunks as they come
          if (!streaming) {
            chunks.push(carry);
            carry = new Uint8Array(0);
          }
        }
        // A last partial frame cannot play, but belongs to the saved clip
        if (carry.length) chunks.push(carry);
        try {
          analysis?.finish();
        } catch {
          // analysis is best-effort; never let it break the download
        }
        blob = new Blob(chunks as BlobPart[], { type: contentType });
        emptyAudio = !framed && !holdsAudio(chunks, contentType);
      } else {
        // (read piece by piece only to count the bytes for the console line)
        const chunks: Uint8Array[] = [];
        const reader = response.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          received += value.length;
        }
        blob = new Blob(chunks as BlobPart[], { type: contentType }); // typed, or its replay loses exact times (RT-136)
        emptyAudio = !holdsAudio(chunks, contentType);
      }
      // A 200 with no audio in it is a failure, not a clip (RT-99): cached, it
      // would be replayed as silence on every later click. Rejecting instead
      // makes ChatGPT ask again on the next click. A TypeError, as fetch
      // itself raises for a response that never properly arrived.
      if (emptyAudio) throw new TypeError('The read-aloud response held no audio.');
      downloaded = true; // from here on, nothing that goes wrong is the download's fault
      if (debugEnabled() && analysis) {
        lookAhead.push({ at: 'end', seconds: analysis.framesFed() * analysis.frameSeconds() - (stream?.audio.currentTime ?? 0) });
      }
      if (messageId) cacheClip(messageId, blob);
      if (stream) {
        // Already playing (or closed/replaced meanwhile: then nothing to do)
        const live = stream;
        if (live.audio.isConnected && !ourOwn(() => live.finish(blob)) && requestId === latestRequestId) {
          // The stream is past helping: a new element plays the whole clip
          // from the same position. (The player attaches to it on COMPLETED.)
          const at = { time: live.audio.currentTime || 0, resumed: false };
          ourOwn(() => playBlob(requestId, blob, unplayable, at.time > 0 ? at : null));
        }
      } else if (requestId === latestRequestId) {
        // A newer read-aloud started, or the user closed the player, while we
        // downloaded: keep the clip for replay, but don't play it
        ourOwn(() => playBlob(requestId, blob, unplayable, resumeAt !== null ? { time: resumeAt, resumed: true } : null));
      }
      debugLog('clip ready', { requestId, bytes: blob.size, type: contentType, streamed: !!stream });
      announced = true;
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
      if (downloaded) {
        // Something of ours threw after the download completed (RT-119):
        // ChatGPT's request succeeded, and it is answered as such
        ourOwn(() => {
          throw error;
        });
        if (!announced) postToContentScript('SYNTHESIZE_REQUEST_COMPLETED', requestId, { statusCode: response.status });
        if (!callerSignal?.aborted) expectSilentPlay(); // as below: ChatGPT plays this one too
        return silentResponse();
      }
      const aborted = wasAborted(error);
      analysis?.stop('download interrupted');
      // A broken connection is not a Stop: whatever already arrived keeps
      // playing to its end, and only then does the player show the error
      // (RT-96). The partial clip is never cached or offered for download. A
      // real abort, or nothing playable yet, removes the element at once.
      const buffered = !aborted && !!stream && stream.keepBuffered();
      if (!buffered) dropStream(stream);
      const offline = !aborted && !emptyAudio && isOffline();
      failed('download', `Audio download interrupted: ${String(error)}`, {
        status: response.status,
        cause: emptyAudio ? 'empty' : offline ? 'offline' : errorName(error),
        reason: aborted ? undefined : emptyAudio ? 'empty' : offline ? 'offline' : 'error',
        aborted,
        buffered,
      });
      throw error;
    }

    // ChatGPT plays this silent clip next, unless it has cancelled the request
    // (then it never sees the response) (RT-102)
    if (!callerSignal?.aborted) expectSilentPlay();
    return silentResponse();
  };
  const work = download();
  // The download is no longer abortable-from-close once it has settled
  void work
    .finally(() => {
      if (inFlight.get(requestId) === abortIfDetached) inFlight.delete(requestId);
    })
    .catch(() => {});
  // Whichever settles first answers ChatGPT; the other is still handled
  work.catch(() => {});
  callerGone.catch(() => {});
  return Promise.race([work, callerGone]);
};

export {};
