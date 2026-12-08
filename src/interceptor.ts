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
// Messages whose clip was dropped to stay under the memory cap. ChatGPT can
// only replay its silent copy of these, so the player says to reload instead.
const evicted = new Set<string>();
// The saved message the user last clicked inside, until ChatGPT plays audio,
// a request goes out, or the window expires
let armed: { messageId: string; at: number } | null = null;
// The read-aloud the user wants to hear now; null after they closed the player
let latestRequestId: string | null = null;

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
    | 'PAUSES',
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

// Bytes at the start of `bytes` that form whole ADTS frames
function wholeFrames(bytes: Uint8Array): number {
  let at = 0;
  while (at + 7 <= bytes.length && bytes[at] === 0xff && (bytes[at + 1] & 0xf6) === 0xf0) {
    const length = ((bytes[at + 3] & 0x03) << 11) | (bytes[at + 4] << 3) | (bytes[at + 5] >> 5);
    if (length < 7 || at + length > bytes.length) break;
    at += length;
  }
  return at;
}

interface ClipStream {
  audio: HTMLAudioElement;
  // Queues bytes for playback; false once streaming has failed or stopped
  append(bytes: Uint8Array): boolean;
  // Give up streaming; the full clip plays once downloaded
  abandon(reason: string): void;
  // The download is complete: end the stream (or, if it failed, switch the
  // element to the full clip at the same position)
  finish(blob: Blob): void;
}

function startStream(requestId: string): ClipStream {
  const audio = createAudioElement(requestId);
  audio.dataset.streaming = 'true';
  const source = new MediaSource();
  audio.src = URL.createObjectURL(source);
  let buffer: SourceBuffer | null = null;
  let failed = false;
  let started = false;
  let ending = false;
  let fullClip: string | null = null; // the downloaded clip's URL, once finished
  const queue: Uint8Array[] = [];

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
      try {
        buffer.appendBuffer(next as Uint8Array<ArrayBuffer>);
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
    append(bytes) {
      if (failed || !ours()) return false;
      queue.push(bytes);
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

async function reportPauses(requestId: string, blob: Blob): Promise<void> {
  // A superseded clip's pauses are never used (the player reset for the newer
  // one and the report below is dropped anyway), so skip the whole-clip decode
  // rather than spend it on a clip that is no longer current (RT-91).
  if (requestId !== latestRequestId) return;
  // Always report once, even when there are no pauses: an empty list tells the
  // player "pauses are known, there just aren't any" so the Follow button stops
  // waiting on "loading" (RT-84). Skips then move exactly 10 seconds.
  let pauses: number[][] = [];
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
  if (requestId === latestRequestId) postToContentScript('PAUSES', requestId, { pauses });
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
      const cut = wholeFrames(bytes);
      if (cut > 0) {
        // Whole frames only, and split so no single append is enormous. (This
        // does not sidestep the buffer quota — the whole clip is still queued
        // at once — which is why very large replays take the Blob path above.)
        for (let at = 0; at < cut; ) {
          const piece = wholeFrames(bytes.subarray(at, Math.min(cut, at + REPLAY_PIECE_BYTES))) || cut - at;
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
    try {
      // Do not let the caller finish its silent playback while we still need
      // the original response stream. Its playback cleanup can abort the shared
      // request signal, which would cut off our download too.
      let blob: Blob;
      maybeWarnNoStream(contentType); // one line if it's an audio type we can't stream
      if (canStream(contentType) && requestId === latestRequestId) {
        stream = startStream(requestId);
        const chunks: Uint8Array[] = [];
        const reader = response.body.getReader();
        let carry = new Uint8Array(0);
        let streaming = true;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          if (!streaming) continue;
          const bytes = new Uint8Array(carry.length + value.length);
          bytes.set(carry);
          bytes.set(value, carry.length);
          const cut = wholeFrames(bytes);
          carry = bytes.slice(cut);
          if (cut > 0) streaming = stream.append(bytes.subarray(0, cut));
          // Not ADTS after all: stop trying (the full clip plays once downloaded)
          else if (carry.length > MAX_UNFRAMED_BYTES) {
            stream.abandon('no ADTS frames');
            streaming = false;
          }
        }
        if (streaming && carry.length) stream.append(carry);
        blob = new Blob(chunks as BlobPart[], { type: contentType });
      } else {
        blob = await new Response(response.body).blob();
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
      void reportPauses(requestId, blob);
    } catch (error) {
      dropStream(stream);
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
    })
    .catch(() => {});
  // Whichever settles first answers ChatGPT; the other is still handled
  work.catch(() => {});
  callerGone.catch(() => {});
  return Promise.race([work, callerGone]);
};

export {};
