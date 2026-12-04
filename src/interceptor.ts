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
// This script cannot use chrome.* APIs (MAIN world); it talks to the content
// script via window.postMessage.

const SYNTHESIZE_PATH = '/backend-api/synthesize';
const AUDIO_ELEMENT_ID = 'chatgpt-read-aloud-controls-audio';
const MESSAGE_SOURCE = 'chatgpt-read-aloud-controls';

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

// Clips kept for replay and download, bounded by count and by total size (a
// minute of speech is roughly 0.5–1 MB). Least recently used goes first.
const MAX_CACHED_CLIPS = 20;
const MAX_CACHED_BYTES = 48 * 1024 * 1024;

let requestCounter = 0;
const audioCache = new Map<string, Blob>(); // message id → clip, oldest first
// The saved message the user last clicked inside, until ChatGPT plays audio,
// a request goes out, or the window expires
let armed: { messageId: string; at: number } | null = null;

let cachedBytes = 0;

function cacheClip(messageId: string, blob: Blob): void {
  const previous = audioCache.get(messageId);
  if (previous) {
    audioCache.delete(messageId); // re-insert so it becomes the newest
    cachedBytes -= previous.size;
  }
  audioCache.set(messageId, blob);
  cachedBytes += blob.size;
  // Map iterates in insertion order, so the first key is the least recently used
  while (audioCache.size > 1 && (audioCache.size > MAX_CACHED_CLIPS || cachedBytes > MAX_CACHED_BYTES)) {
    const [oldestId, oldest] = audioCache.entries().next().value as [string, Blob];
    audioCache.delete(oldestId);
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

function postToContentScript(
  type: 'SYNTHESIZE_REQUEST_INTERCEPTED' | 'SYNTHESIZE_REQUEST_COMPLETED' | 'SYNTHESIZE_REQUEST_FAILED',
  requestId: string,
  url: string,
  extra: Record<string, unknown> = {},
): void {
  window.postMessage({ source: MESSAGE_SOURCE, type, requestId, url, ...extra }, window.location.origin);
}

function silentResponse(): Response {
  const bytes = Uint8Array.from(atob(SILENT_AAC_BASE64), (c) => c.charCodeAt(0));
  return new Response(bytes, {
    status: 200,
    statusText: 'OK',
    headers: { 'content-type': 'audio/aac' },
  });
}

function createAudioElement(): HTMLAudioElement {
  const previous = document.getElementById(AUDIO_ELEMENT_ID) as HTMLAudioElement | null;
  if (previous) {
    // Release the previous clip's blob if the content script hasn't already
    // (e.g. rapid consecutive read-alouds)
    if (previous.src.startsWith('blob:')) URL.revokeObjectURL(previous.src);
    previous.remove();
  }
  const audio = document.createElement('audio');
  audio.id = AUDIO_ELEMENT_ID;
  audio.style.display = 'none';
  audio.preload = 'auto';
  document.body.appendChild(audio);
  return audio;
}

// Buffer the whole clip into a Blob, point the <audio> element at it, and start
// playback. This is the most robust option: progressive MediaSource playback of
// raw ADTS — or of a hand-rolled fragmented-MP4 remux — is rejected by
// Chromium's decoder at fragment boundaries during live playback
// (PIPELINE_ERROR_DECODE), whereas a complete Blob decodes reliably. The
// trade-off is that playback starts only once the download finishes; the player
// UI shows a loading state until then.
async function downloadAndPlay(audio: HTMLAudioElement, body: ReadableStream<Uint8Array>): Promise<Blob> {
  const blob = await new Response(body).blob();
  // A newer read-aloud replaced this element while we downloaded: keep the
  // clip for later, but don't play it over the newer one
  if (audio.isConnected) playBlob(audio, blob);
  return blob;
}

function playBlob(audio: HTMLAudioElement, blob: Blob): void {
  audio.src = URL.createObjectURL(blob);
  // The user just clicked "Read aloud" so transient activation should allow
  // autoplay; if the browser blocks it, the player UI's play button works.
  nativePlay.call(audio).catch(() => {});
}

// Plays a clip we already have, announcing it to the content script exactly
// like a fresh download so the player UI binds the same way
function replayFromCache(messageId: string): void {
  const blob = audioCache.get(messageId);
  if (!blob) return;
  cacheClip(messageId, blob); // most recently used
  const url = `${SYNTHESIZE_PATH}?message_id=${encodeURIComponent(messageId)}`;
  const requestId = `ra-${++requestCounter}`;
  postToContentScript('SYNTHESIZE_REQUEST_INTERCEPTED', requestId, url);
  playBlob(createAudioElement(), blob);
  postToContentScript('SYNTHESIZE_REQUEST_COMPLETED', requestId, url, { statusCode: 200 });
}

// Arm on a click inside a message we hold a clip for. Cheap by design: bails
// out before any DOM walk unless we hold clips and a button was clicked.
document.addEventListener(
  'click',
  (event) => {
    armed = null;
    if (audioCache.size === 0) return;
    const button = (event.target as Element | null)?.closest?.('button');
    if (!button) return;
    const messageId = messageIdNear(button);
    if (messageId && audioCache.has(messageId)) armed = { messageId, at: Date.now() };
  },
  { capture: true, passive: true },
);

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
        replayFromCache(messageId);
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

  const requestId = `ra-${++requestCounter}`;
  postToContentScript('SYNTHESIZE_REQUEST_INTERCEPTED', requestId, url);

  let response: Response;
  try {
    response = await originalFetch.call(this, input, init);
  } catch (error) {
    postToContentScript('SYNTHESIZE_REQUEST_FAILED', requestId, url, {
      error: `Audio request failed before downloading: ${String(error)}`,
    });
    throw error;
  }

  if (!response.ok || !response.body) {
    postToContentScript('SYNTHESIZE_REQUEST_FAILED', requestId, url, {
      error: `HTTP ${response.status}`,
    });
    return response;
  }

  // Only substitute the silent clip for a genuine audio response — anything
  // else passes through untouched so ChatGPT's own handling is never broken
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  if (!contentType.startsWith('audio/')) {
    postToContentScript('SYNTHESIZE_REQUEST_FAILED', requestId, url, {
      error: `Unexpected content-type: ${contentType || '(none)'}`,
    });
    return response;
  }

  const audio = createAudioElement();
  try {
    // Do not let the caller finish its silent playback while we still need
    // the original response stream. Its playback cleanup can abort the shared
    // request signal, which would cut off our download too.
    const blob = await downloadAndPlay(audio, response.body);
    if (messageId) cacheClip(messageId, blob);
    postToContentScript('SYNTHESIZE_REQUEST_COMPLETED', requestId, url, {
      statusCode: response.status,
    });
  } catch (error) {
    postToContentScript('SYNTHESIZE_REQUEST_FAILED', requestId, url, {
      error: `Audio download interrupted: ${String(error)}`,
    });
    throw error;
  }

  return silentResponse();
};

export {};
