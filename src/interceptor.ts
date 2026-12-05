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
// newer request started — or after the user closed the player, which posts
// CANCEL_PLAYBACK — is kept for replay but never played. The element carries
// its request id so the content script binds exactly that clip.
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

// Messages carry no URL: the synthesize URL holds conversation and message ids
// the content script doesn't need
function postToContentScript(
  type:
    | 'SYNTHESIZE_REQUEST_INTERCEPTED'
    | 'SYNTHESIZE_REQUEST_COMPLETED'
    | 'SYNTHESIZE_REQUEST_FAILED'
    | 'REPLAY_UNAVAILABLE',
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

// We buffer the whole clip into a Blob before playing it. This is the most
// robust option: progressive MediaSource playback of raw ADTS — or of a
// hand-rolled fragmented-MP4 remux — is rejected by Chromium's decoder at
// fragment boundaries during live playback (PIPELINE_ERROR_DECODE), whereas a
// complete Blob decodes reliably. The trade-off is that playback starts only
// once the download finishes; the player UI shows a loading state until then.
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
function replayFromCache(messageId: string): void {
  const blob = audioCache.get(messageId);
  if (!blob) return;
  cacheClip(messageId, blob); // most recently used
  const requestId = `ra-${++requestCounter}`;
  latestRequestId = requestId;
  postToContentScript('SYNTHESIZE_REQUEST_INTERCEPTED', requestId, { fromClick: true }); // armed by a click
  playBlob(requestId, blob);
  postToContentScript('SYNTHESIZE_REQUEST_COMPLETED', requestId, { statusCode: 200 });
}

// The user closed the player while this request was still loading: its
// download is kept for replay but must not start playing. A page script could
// forge this message too, but it can only stop audio.
window.addEventListener('message', (event: MessageEvent) => {
  if (event.source !== window || event.data?.source !== MESSAGE_SOURCE) return;
  if (event.data.type !== 'CANCEL_PLAYBACK') return;
  const { requestId } = event.data;
  if (requestId === latestRequestId) latestRequestId = null;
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

  let response: Response;
  try {
    response = await originalFetch.call(this, input, init);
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

  try {
    // Do not let the caller finish its silent playback while we still need
    // the original response stream. Its playback cleanup can abort the shared
    // request signal, which would cut off our download too.
    const blob = await new Response(response.body).blob();
    if (messageId) cacheClip(messageId, blob);
    // A newer read-aloud started, or the user closed the player, while we
    // downloaded: keep the clip for replay, but don't play it
    if (requestId === latestRequestId) playBlob(requestId, blob);
    postToContentScript('SYNTHESIZE_REQUEST_COMPLETED', requestId, {
      statusCode: response.status,
    });
  } catch (error) {
    postToContentScript('SYNTHESIZE_REQUEST_FAILED', requestId, {
      error: `Audio download interrupted: ${String(error)}`,
      aborted: isAbort(error),
    });
    throw error;
  }

  return silentResponse();
};

export {};
