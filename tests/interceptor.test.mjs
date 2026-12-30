import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const code = ts.transpileModule(readFileSync(new URL('../src/interceptor.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;

function loadInterceptor(fetch, { MediaSource, OfflineAudioContext, AudioDecoder, EncodedAudioChunk, clock = { now: 0 }, online = true, version, manualTimers = false, playsResponses = true, storage = {} } = {}) {
  const messages = [];
  const elements = [];
  let lastElement = null; // the newest element, even once it is removed
  const blobs = [];
  class TestURL extends URL {
    static createObjectURL(blob) {
      blobs.push(blob);
      return `blob:test-${blobs.length}`;
    }
    static revokeObjectURL() {}
  }
  const windowListeners = [];
  const window = {
    fetch,
    location: { origin: 'https://chatgpt.com', pathname: '/c/one' },
    postMessage: (message) => messages.push(message),
    addEventListener: (type, listener) => windowListeners.push(listener),
  };
  // Records the media title at the moment each element starts playing
  const mediaSession = { metadata: null };
  const titlesAtPlay = [];
  // The element's settings and position at the moment it starts playing
  const playsWith = [];
  // Message containers the interceptor can look up by id. querySelectorAll
  // returns only connected nodes, as a real DOM does, so a removed reply is not
  // found (this is how a Stop, whose node stays, is told from a chat switch).
  const messageNodes = [];
  const document = {
    getElementById: (id) => elements.find((element) => element.id === id),
    querySelectorAll: () => messageNodes.filter((node) => node.isConnected),
    createElement: () => {
      const element = {
        src: '', style: {}, dataset: {}, isConnected: false, paused: false, currentTime: 0,
        error: null, // a test sets a MediaError-like { code } before dispatching 'error'
        listeners: {},
        addEventListener(type, listener) { (this.listeners[type] ??= []).push(listener); },
        dispatch(type) { (this.listeners[type] ?? []).forEach((listener) => listener()); },
        // The real element reflects its src attribute; the interceptor's error
        // handler reads it to tell a decode error from a closed (emptied) player
        getAttribute(name) { return name === 'src' ? (this.src || null) : null; },
        pause() { this.paused = true; },
        remove() { elements.splice(elements.indexOf(this), 1); this.isConnected = false; },
      };
      return element;
    },
    body: { appendChild: (element) => { elements.push(element); lastElement = element; element.isConnected = true; } },
    addEventListener: (type, listener) => clickListeners.push(listener),
  };
  const clickListeners = [];
  // Stands in for HTMLMediaElement so the interceptor can patch play()
  // The fake play() can refuse, as a browser does when autoplay is blocked
  // (RT-107): set autoplay.blocked.
  const autoplay = { blocked: false };
  class TestMediaElement {
    constructor() { this.id = ''; this.tagName = 'AUDIO'; this.srcObject = null; this.src = ''; this.duration = NaN; this.listeners = {}; }
    addEventListener(type, listener) { (this.listeners[type] ??= []).push(listener); }
    dispatch(type) { (this.listeners[type] ?? []).splice(0).forEach((listener) => listener()); }
    play() {
      // (only our own element's playback is recorded, not ChatGPT's)
      if (!(this instanceof TestMediaElement)) {
        titlesAtPlay.push(mediaSession.metadata?.title ?? null);
        playsWith.push({ volume: this.volume, muted: this.muted, playbackRate: this.playbackRate, defaultPlaybackRate: this.defaultPlaybackRate, currentTime: this.currentTime });
      }
      if (autoplay.blocked) return Promise.reject(new DOMException('play() failed because the user didn\'t interact with the document first.', 'NotAllowedError'));
      return Promise.resolve();
    }
  }
  const warnings = [];
  const navigator = { mediaSession, onLine: online };
  // manualTimers: timeouts the interceptor sets run only when the test says
  // so (runTimers), so "nothing happens later either" can be checked without
  // waiting out a real delay
  const timers = [];
  const timeouts = manualTimers
    ? { setTimeout: (callback) => timers.push(callback), clearTimeout: (id) => { timers[id - 1] = null; } }
    : { setTimeout, clearTimeout };
  const runTimers = async () => {
    for (let rounds = 0; rounds < 50 && timers.some(Boolean); rounds++) {
      for (const callback of timers.splice(0)) callback?.();
      await setImmediate();
    }
  };
  vm.runInNewContext(code, {
    window, document, URL: TestURL, Response, Request, AbortController, DOMException, Uint8Array, Int16Array, Float32Array, Blob, atob, exports: {}, MediaSource, OfflineAudioContext, AudioDecoder, EncodedAudioChunk,
    localStorage: { getItem: (key) => storage[key] ?? null },
    console: { warn: (message) => warnings.push(message), log: () => {} }, ...timeouts,
    HTMLMediaElement: TestMediaElement, Date: { now: () => clock.now },
    navigator, getComputedStyle: (element) => ({ display: element.display ?? 'block' }),
    // The build puts the version here (vite.config.ts); without it the line just omits it
    ...(version ? { __EXTENSION_VERSION__: version } : {}),
    MediaMetadata: class { constructor(init) { this.title = init.title; } },
  });
  // A click on a toolbar button of a message. The id holder sits in a sibling
  // branch of a shared ancestor, as in ChatGPT's DOM.
  const clickInMessage = (messageId) => {
    const holder = { getAttribute: (name) => (name === 'data-chatgpt-selection-message-id' ? messageId : null) };
    const turn = { matches: () => false, querySelector: () => holder, parentElement: null };
    const bar = { matches: () => false, querySelector: () => null, parentElement: turn };
    const button = { matches: () => false, querySelector: () => null, parentElement: bar, closest: (selector) => (selector.startsWith('#') ? null : button) };
    clickListeners.forEach((listener) => listener({ target: button }));
  };
  // A click on a button of the extension's own player (Close, play, ...)
  const clickInPlayer = () => {
    const button = { matches: () => false, querySelector: () => null, parentElement: null, closest: () => button };
    clickListeners.forEach((listener) => listener({ target: button }));
  };
  // A click on a menu item rendered outside any message (a portalled menu)
  const clickMenuItem = () => {
    const item = { matches: (sel) => sel.includes('menuitem'), querySelector: () => null, parentElement: null };
    item.closest = (selector) => (selector.startsWith('#') ? null : item);
    clickListeners.forEach((listener) => listener({ target: item }));
  };
  // A click on something that is neither a button nor a menu item
  const clickElsewhere = () => clickListeners.forEach((listener) => listener({ target: { closest: () => null } }));
  // ChatGPT's own audio element. What it plays for a read-aloud is always our
  // silent clip (from a response, or replayed from memory), held as a blob.
  const chatGPTAudio = (props = {}) =>
    Object.assign(new TestMediaElement(), { src: 'blob:https://chatgpt.com/silent', duration: SILENT_CLIP_SECONDS }, props);
  // ChatGPT starting its own playback (a replay from memory needs no request)
  const chatGPTPlays = (props = {}) => chatGPTAudio(props).play();
  // ChatGPT plays the audio response it is handed, as the header of
  // src/interceptor.ts describes. playsResponses: false leaves that to the test.
  if (playsResponses) {
    const patched = window.fetch;
    window.fetch = function (...args) {
      return patched.apply(this, args).then((response) => {
        if (response.ok && response.headers.get('content-type') === 'audio/aac') chatGPTPlays().catch(() => {});
        return response;
      });
    };
  }
  // The content script closing the player while a request is loading
  const cancel = (requestId) =>
    windowListeners.forEach((listener) =>
      listener({ source: window, data: { source: 'chatgpt-read-aloud-controls', type: 'CANCEL_PLAYBACK', requestId } }));
  // Any message the content script posts to the interceptor
  const post = (type, extra = {}) =>
    windowListeners.forEach((listener) =>
      listener({ source: window, data: { source: 'chatgpt-read-aloud-controls', type, ...extra } }));
  // Registers a message container the interceptor can find by id; the test can
  // set node.isConnected = false to stand for ChatGPT removing it on a switch
  const addMessageNode = (messageId) => {
    const node = {
      isConnected: true,
      getAttribute: (name) => (name === 'data-chatgpt-selection-message-id' ? messageId : null),
    };
    messageNodes.push(node);
    return node;
  };
  return { window, messages, blobs, elements, lastElement: () => lastElement, clickInMessage, clickMenuItem, clickElsewhere, clickInPlayer, chatGPTPlays, chatGPTAudio, autoplay, clock, cancel, titlesAtPlay, playsWith, post, warnings, addMessageNode, navigator, runTimers };
}

// How long Chrome says the silent clip is (5 frames of 1024 samples at 24 kHz)
const SILENT_CLIP_SECONDS = (5 * 1024) / 24000;

// The smallest thing that counts as audio: one whole ADTS frame (a 200 with
// no frame in it is a failure, RT-99)
const audioFrame = () => adts(20)[0];
const audioResponse = () => new Response(audioFrame(), { headers: { 'content-type': 'audio/aac' } });
// `size` bytes that open with one whole ADTS frame
const clipOfSize = (size) => {
  const clip = new Uint8Array(size);
  clip.set(adts(Math.min(size, 4000))[0]);
  return clip;
};
const synthesizeUrl = (messageId) => `/backend-api/synthesize?message_id=${messageId}&format=aac`;
const types = (messages) => messages.map((message) => message.type);
// Messages other than the pause reports: the interceptor now always reports
// pauses once per completed clip (empty when it has none), and may post
// PAUSES_PARTIAL while a fresh clip streams, so protocol-sequence and count
// assertions look past both (RT-84, live analysis).
const settled = (app) => app.messages.filter((message) => message.type !== 'PAUSES' && message.type !== 'PAUSES_PARTIAL');

test('finishes downloading audio before the caller can finish playback and abort its request', async () => {
  const abort = new AbortController();
  let stream;
  const body = new ReadableStream({
    start(controller) {
      stream = controller;
      abort.signal.addEventListener('abort', () => controller.error(abort.signal.reason));
      controller.enqueue(audioFrame().slice(0, 12));
    },
  });
  const app = loadInterceptor(async () => new Response(body, { headers: { 'content-type': 'audio/aac' } }));
  let returnedEarly = false;
  const result = app.window.fetch('/backend-api/synthesize', { signal: abort.signal }).then(async (response) => {
    await response.arrayBuffer();
    returnedEarly = app.blobs.length === 0;
    abort.abort(); // caller cleanup after its replacement audio finishes
    return response;
  });
  await setImmediate();
  if (!abort.signal.aborted) {
    stream.enqueue(audioFrame().slice(12));
    stream.close();
  }
  await result;
  await setImmediate();
  assert.equal(returnedEarly, false, 'silent playback finished while the real download was still pending');
  assert.deepEqual([...new Uint8Array(await app.blobs[0].arrayBuffer())], [...audioFrame()]);
  assert.equal(settled(app).at(-1).type, 'SYNTHESIZE_REQUEST_COMPLETED');
});

test('reports a failed initial network request separately from a failed download', async () => {
  const error = new TypeError('Failed to fetch');
  const app = loadInterceptor(async () => { throw error; });
  await assert.rejects(app.window.fetch('/backend-api/synthesize'), (caught) => caught === error);
  assert.match(app.messages.at(-1).error, /Audio request failed before downloading/);
});

test('rejects and reports a stream failure instead of returning successful silent audio', async () => {
  const error = new TypeError('Failed to fetch');
  const body = new ReadableStream({ start(controller) { controller.error(error); } });
  const app = loadInterceptor(async () => new Response(body, { headers: { 'content-type': 'audio/aac' } }));
  await assert.rejects(app.window.fetch('/backend-api/synthesize'), (caught) => caught === error);
  assert.match(app.messages.at(-1).error, /Audio download interrupted/);
  assert.equal(app.blobs.length, 0);
});

test('passes non-audio and HTTP error responses through unchanged', async () => {
  for (const response of [
    new Response('{}', { headers: { 'content-type': 'application/json' } }),
    new Response('unauthorized', { status: 401 }),
  ]) {
    const app = loadInterceptor(async () => response);
    assert.equal(await app.window.fetch('/backend-api/synthesize'), response);
    assert.equal(response.bodyUsed, false);
    assert.equal(app.elements.length, 0);
  }
});

test('does not intercept lookalike URLs or change request arguments', async () => {
  for (const input of [
    '/backend-api/conversation?path=/backend-api/synthesize',
    'https://example.com/backend-api/synthesize',
    '/backend-api/synthesize/extra',
  ]) {
    const init = { method: 'POST', body: 'unchanged' };
    const response = new Response('original');
    const app = loadInterceptor(async (actualInput, actualInit) => {
      assert.equal(actualInput, input);
      assert.equal(actualInit, init);
      return response;
    });
    assert.equal(await app.window.fetch(input, init), response);
    assert.equal(app.messages.length, 0);
  }
});

test('replays the saved clip when ChatGPT replays a message from memory', async () => {
  let networkCalls = 0;
  const app = loadInterceptor(async () => { networkCalls++; return audioResponse(); });
  await app.window.fetch(synthesizeUrl('m1'));
  app.messages.length = 0;

  app.clickInMessage('m1');
  await app.chatGPTPlays();

  assert.equal(networkCalls, 1);
  assert.deepEqual(types(app.messages).filter((t) => t !== 'PAUSES'), ['SYNTHESIZE_REQUEST_INTERCEPTED', 'SYNTHESIZE_REQUEST_COMPLETED']);
  assert.equal(app.elements.length, 1);
  assert.equal(app.elements[0].src, 'blob:test-2'); // a fresh URL for the same saved clip
  assert.equal(app.blobs[1], app.blobs[0]);
});

test('does not replay when the click sends a request (first play, or ChatGPT dropped its copy)', async () => {
  const app = loadInterceptor(async () => audioResponse());
  await app.window.fetch(synthesizeUrl('m1'));
  app.messages.length = 0;

  app.clickInMessage('m1');
  await app.window.fetch(synthesizeUrl('m1'));
  await app.chatGPTPlays(); // ChatGPT playing the silent clip we just returned

  assert.deepEqual(types(app.messages).filter((t) => t !== 'PAUSES'), ['SYNTHESIZE_REQUEST_INTERCEPTED', 'SYNTHESIZE_REQUEST_COMPLETED']);
});

test('ignores clicks that never start playback (Copy, thumbs, Stop)', async () => {
  const app = loadInterceptor(async () => audioResponse());
  await app.window.fetch(synthesizeUrl('m1'));
  app.messages.length = 0;

  app.clickInMessage('m1');
  app.clock.now += 5000; // much later, something else on the page plays audio
  await app.chatGPTPlays();

  assert.equal(app.messages.length, 0);
});

test('replays only once per click, and not for video or live streams', async () => {
  const app = loadInterceptor(async () => audioResponse());
  await app.window.fetch(synthesizeUrl('m1'));
  app.messages.length = 0;

  app.clickInMessage('m1');
  await app.chatGPTPlays({ tagName: 'VIDEO' });
  app.clickInMessage('m1');
  await app.chatGPTPlays({ srcObject: {} });
  assert.equal(app.messages.length, 0);

  app.clickInMessage('m1');
  await app.chatGPTPlays();
  await app.chatGPTPlays();
  assert.equal(settled(app).length, 2); // one INTERCEPTED + COMPLETED pair
});

test('does nothing for a message it has never played', async () => {
  const app = loadInterceptor(async () => audioResponse());
  app.clickInMessage('unknown');
  await app.chatGPTPlays();
  assert.equal(app.messages.length, 0);
});

const slowAudio = () => {
  let release;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(audioFrame());
      release = () => controller.close();
    },
  });
  return { response: new Response(body, { headers: { 'content-type': 'audio/aac' } }), release: () => release() };
};

test('a download that finishes after a newer read-aloud is saved but not played', async () => {
  const slow = slowAudio();
  const responses = [slow.response, audioResponse()];
  const app = loadInterceptor(async () => responses.shift());
  const first = app.window.fetch(synthesizeUrl('m1'));
  await setImmediate();
  await app.window.fetch(synthesizeUrl('m2')); // clicked later, finished first
  slow.release();
  await first;

  assert.equal(app.elements.length, 1);
  assert.equal(app.elements[0].dataset.requestId, 'ra-2'); // the newer click plays
  assert.equal(app.blobs.length, 1); // m1 never got a URL, so it never played
  app.messages.length = 0;
  app.clickInMessage('m1');
  await app.chatGPTPlays();
  assert.equal(settled(app).length, 2); // m1 was still saved
});

test('closing the player while loading keeps the clip but never plays it', async () => {
  const slow = slowAudio();
  const app = loadInterceptor(async () => slow.response);
  const pending = app.window.fetch(synthesizeUrl('m1'));
  await setImmediate();
  app.cancel('ra-1');
  slow.release();
  await pending;

  assert.equal(app.elements.length, 0);
  assert.equal(settled(app).at(-1).type, 'SYNTHESIZE_REQUEST_COMPLETED');
  app.messages.length = 0;
  app.clickInMessage('m1');
  await app.chatGPTPlays();
  assert.equal(settled(app).length, 2); // replayable later
});

test('a cancel that arrives just after the clip started stops it', async () => {
  const app = loadInterceptor(async () => audioResponse());
  await app.window.fetch(synthesizeUrl('m1')); // finished and playing
  const element = app.elements[0];
  app.cancel('ra-1'); // the user pressed × a moment earlier
  assert.equal(element.paused, true);
  assert.equal(app.elements.length, 0);
});

test('a cancel for an older request does not stop the current one', async () => {
  const slow = slowAudio();
  const app = loadInterceptor(async () => slow.response);
  const pending = app.window.fetch(synthesizeUrl('m1'));
  await setImmediate();
  app.cancel('ra-0'); // stale: the player closed an earlier read-aloud
  slow.release();
  await pending;
  assert.equal(app.elements.length, 1);
});

test('the element carries its request id and messages carry no URL', async () => {
  const app = loadInterceptor(async () => audioResponse());
  await app.window.fetch(synthesizeUrl('m1'));
  assert.equal(app.elements[0].dataset.requestId, app.messages[0].requestId);
  assert.ok(app.messages.every((message) => !('url' in message)));
});

test('the OS media title is neutral before playback starts', async () => {
  const app = loadInterceptor(async () => audioResponse());
  await app.window.fetch(synthesizeUrl('m1'));
  assert.deepEqual(app.titlesAtPlay, ['ChatGPT Read Aloud']);
});

test('flags an aborted request so the player can close quietly', async () => {
  const abort = Object.assign(new Error('The user aborted a request.'), { name: 'AbortError' });
  const app = loadInterceptor(async () => { throw abort; });
  await assert.rejects(app.window.fetch(synthesizeUrl('m1')));
  assert.equal(app.messages.at(-1).aborted, true);

  // ...and when the abort cuts off the download midway
  const body = new ReadableStream({ start(controller) { controller.error(abort); } });
  const midway = loadInterceptor(async () => new Response(body, { headers: { 'content-type': 'audio/aac' } }));
  await assert.rejects(midway.window.fetch(synthesizeUrl('m1')));
  assert.equal(midway.messages.at(-1).aborted, true);
});

test('keeps any number of small clips (no count cap)', async () => {
  const app = loadInterceptor(async () => audioResponse());
  for (let i = 0; i < 30; i++) await app.window.fetch(synthesizeUrl(`m${i}`));
  app.messages.length = 0;
  app.clickInMessage('m0');
  await app.chatGPTPlays();
  assert.equal(settled(app).length, 2);
});

test('evicts the least recently used clips past 48 MB, and says so on replay', async () => {
  const MB = 1024 * 1024;
  const big = () => new Response(clipOfSize(20 * MB), { headers: { 'content-type': 'audio/aac' } });
  const app = loadInterceptor(async () => big());
  await app.window.fetch(synthesizeUrl('m0'));
  await app.window.fetch(synthesizeUrl('m1'));
  app.clickInMessage('m0');
  await app.chatGPTPlays(); // replaying m0 makes it the newest
  await app.window.fetch(synthesizeUrl('m2')); // 60 MB: evicts m1, not m0
  app.messages.length = 0;

  // m1 was dropped: ChatGPT can only replay silence, so the player is told
  app.clickInMessage('m1');
  await app.chatGPTPlays();
  assert.deepEqual(app.messages.map((m) => m.type), ['REPLAY_UNAVAILABLE']);
  assert.equal(app.elements.length, 1, 'nothing new plays');
  app.messages.length = 0;
  app.clickInMessage('m0');
  await app.chatGPTPlays();
  assert.equal(settled(app).length, 2);
});

test('replays when Read aloud is an item in a menu opened from the message', async () => {
  const app = loadInterceptor(async () => audioResponse());
  await app.window.fetch(synthesizeUrl('m1'));
  app.messages.length = 0;

  app.clickInMessage('m1'); // "More actions"
  app.clickMenuItem(); // "Read aloud", rendered outside the message
  await app.chatGPTPlays();

  assert.deepEqual(types(app.messages).filter((t) => t !== 'PAUSES'), ['SYNTHESIZE_REQUEST_INTERCEPTED', 'SYNTHESIZE_REQUEST_COMPLETED']);
  assert.equal(app.messages[0].fromClick, true);
});

test('a menu item long after the message click does not arm replay', async () => {
  const app = loadInterceptor(async () => audioResponse());
  await app.window.fetch(synthesizeUrl('m1'));
  app.messages.length = 0;

  app.clickInMessage('m1');
  app.clock.now += 11_000;
  app.clickMenuItem();
  await app.chatGPTPlays();
  assert.equal(app.messages.length, 0);
});

test('tells the player whether a request is for the message just clicked in', async () => {
  const app = loadInterceptor(async () => audioResponse());
  app.clickInMessage('m1');
  await app.window.fetch(synthesizeUrl('m1'));
  assert.equal(app.messages[0].fromClick, true);

  app.messages.length = 0;
  app.clickInMessage('m1');
  await app.window.fetch(synthesizeUrl('m2')); // another message's audio
  assert.equal(app.messages[0].fromClick, false);

  app.messages.length = 0;
  app.clock.now += 11_000; // no recent click
  await app.window.fetch(synthesizeUrl('m1'));
  assert.equal(app.messages[0].fromClick, false);
});

test('a click on neither a button nor a menu item disarms replay', async () => {
  const app = loadInterceptor(async () => audioResponse());
  await app.window.fetch(synthesizeUrl('m1'));
  app.messages.length = 0;
  app.clickInMessage('m1');
  app.clickElsewhere();
  await app.chatGPTPlays();
  assert.equal(app.messages.length, 0);
});

// The byte length of each whole ADTS frame in a buffer, and the number each
// frame carries in its payload (see numberedFrames; -1 when it carries none).
function framesIn(bytes) {
  const out = [];
  let at = 0;
  while (at + 7 <= bytes.length && bytes[at] === 0xff && (bytes[at + 1] & 0xf6) === 0xf0) {
    const length = ((bytes[at + 3] & 0x03) << 11) | (bytes[at + 4] << 3) | (bytes[at + 5] >> 5);
    if (length < 7 || at + length > bytes.length) break;
    out.push({ length, id: length >= 10 ? (bytes[at + 7] << 16) | (bytes[at + 8] << 8) | bytes[at + 9] : -1 });
    at += length;
  }
  return out;
}

// A fake MediaSource that records what is appended and models the parts of
// Chrome's SourceBuffer the interceptor relies on (measured in real Chrome,
// see the real-browser lane and PR 4's notes):
// - "sequence" mode: each whole frame lands one frame after the last, or at
//   `timestampOffset` once that is set; `buffered` reflects the frames held.
// - `quotaBytes`: before an append that would not fit, frames behind the
//   playhead are evicted from the front, only as many as needed; if that is
//   not enough the append throws QuotaExceededError and changes nothing.
// - remove(), abort(), and appends or removes reopening an ended stream.
// - `updating` turns false one task before "updateend" is delivered, as the
//   spec says; `betweenUpdates` runs in that gap (a network chunk arriving
//   there starts the next append before the previous updateend is heard).
// `playhead` returns the element's current time. `bufferedEnd` lets a test
// force the buffered end out of step with the appended frames, to exercise
// the timeline canary.
function fakeMediaSource({ failAppend = false, sampleRate = 24000, bufferedEnd, quotaBytes = Infinity, playhead = () => 0, betweenUpdates } = {}) {
  const sources = [];
  const frameSeconds = 1024 / sampleRate;
  class FakeSourceBuffer {
    constructor(source) {
      this.source = source; this.updating = false; this.appended = []; this.frames = 0; this.listeners = {};
      this.slots = new Map(); // frame position on the timeline → { length, id }
      this.next = 0; // position the next appended frame lands at
      this.removed = []; this.offsets = []; this.quotaErrors = 0; this.aborts = 0;
    }
    addEventListener(type, listener) { (this.listeners[type] ??= []).push(listener); }
    positions() { return [...this.slots.keys()].sort((x, y) => x - y); }
    // Frames that do not sit at their own time (numbered frames only)
    misplaced() { return this.positions().filter((at) => this.slots.get(at).id !== at); }
    get buffered() {
      const runs = [];
      for (const at of this.positions()) {
        if (runs.length && runs.at(-1)[1] === at) runs.at(-1)[1] = at + 1;
        else runs.push([at, at + 1]);
      }
      const times = runs.map(([from, to]) => [from * frameSeconds, to * frameSeconds]);
      if (bufferedEnd && times.length) times.at(-1)[1] = bufferedEnd(this.frames, frameSeconds);
      return { length: times.length, start: (i) => times[i][0], end: (i) => times[i][1] };
    }
    get timestampOffset() { return this.next * frameSeconds; }
    set timestampOffset(seconds) {
      if (this.updating) throw new Error('InvalidStateError: timestampOffset while updating');
      this.source.reopen();
      this.next = Math.round(seconds / frameSeconds);
      this.offsets.push(seconds);
    }
    abort() {
      if (this.source.readyState !== 'open') throw new Error('InvalidStateError: abort while not open');
      this.aborts++;
    }
    // `apply` is the change itself: `buffered` shows it only once it is parsed
    finishUpdate(apply) {
      const done = () => (this.listeners.updateend ?? []).forEach((f) => f());
      setTimeout(() => {
        apply();
        this.updating = false;
        if (!betweenUpdates) return done();
        betweenUpdates(this);
        setTimeout(done, 0);
      }, 0);
    }
    appendBuffer(bytes) {
      if (failAppend) throw new Error('decode');
      // The real SourceBuffer throws if appended while still updating; the
      // interceptor's pump() must respect `updating` and never do this.
      if (this.updating) throw new Error('InvalidStateError: appendBuffer while updating');
      let held = 0;
      for (const frame of this.slots.values()) held += frame.length;
      const needed = held + bytes.length - quotaBytes;
      if (needed > 0) {
        const head = Math.floor(playhead() / frameSeconds);
        const evict = [];
        let freed = 0;
        for (const at of this.positions()) {
          if (at >= head || freed >= needed) break;
          evict.push(at);
          freed += this.slots.get(at).length;
        }
        if (freed < needed) {
          this.quotaErrors++;
          throw Object.assign(new Error('The SourceBuffer is full, and cannot free space to append additional buffers.'), { name: 'QuotaExceededError' });
        }
        evict.forEach((at) => this.slots.delete(at));
      }
      this.source.reopen();
      this.updating = true;
      this.appended.push(bytes.slice());
      const parsed = framesIn(bytes);
      this.finishUpdate(() => {
        for (const frame of parsed) {
          this.slots.set(this.next++, frame);
          this.frames++;
        }
      });
    }
    remove(from, to) {
      if (this.updating) throw new Error('InvalidStateError: remove while updating');
      this.source.reopen();
      this.updating = true;
      this.removed.push([from, to]);
      this.finishUpdate(() => {
        for (const at of this.positions()) {
          if (at * frameSeconds >= from - 1e-9 && at * frameSeconds < to) this.slots.delete(at);
        }
      });
    }
  }
  class FakeMediaSource {
    static isTypeSupported(type) { return type === 'audio/aac'; }
    constructor() {
      this.readyState = 'closed'; this.ended = false; this.endings = 0; this.duration = NaN; this.listeners = {}; sources.push(this);
      setTimeout(() => { this.readyState = 'open'; (this.listeners.sourceopen ?? []).forEach((f) => f()); }, 0);
    }
    addEventListener(type, listener) { (this.listeners[type] ??= []).push(listener); }
    addSourceBuffer() { this.buffer = new FakeSourceBuffer(this); return this.buffer; }
    endOfStream() { this.ended = true; this.endings++; this.readyState = 'ended'; }
    // How far the playhead may go beyond what is buffered while the stream is open
    setLiveSeekableRange(start, end) { this.live = [start, end]; this.liveRanges = [...(this.liveRanges ?? []), [start, end]]; }
    clearLiveSeekableRange() { this.live = null; }
    // An append, a remove or a new timestampOffset reopens an ended stream
    reopen() { if (this.readyState === 'ended') { this.readyState = 'open'; this.ended = false; } }
  }
  return { MediaSource: FakeMediaSource, sources };
}

// ADTS frames of the given lengths (headers only matter here)
function adts(...lengths) {
  return lengths.map((length) => {
    const frame = new Uint8Array(length);
    frame.set([0xff, 0xf9, 0x58, 0x40 | ((length >> 11) & 3), (length >> 3) & 0xff, ((length & 7) << 5) | 0x1f, 0xfc]);
    return frame;
  });
}

// A response whose body arrives in the given pieces, one per turn
function streamedResponse(pieces, delay = 5) {
  let i = 0;
  const body = new ReadableStream({
    async pull(controller) {
      await new Promise((r) => setTimeout(r, delay));
      if (i < pieces.length) controller.enqueue(pieces[i++]);
      else controller.close();
    },
  });
  return new Response(body, { headers: { 'content-type': 'audio/aac' } });
}

const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0)); };

// Wait until a condition holds, with a hard cap so a stuck test fails instead of hanging
const waitFor = async (cond, timeout = 5000) => {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeout) throw new Error('waitFor: timed out');
    await new Promise((r) => setTimeout(r, 1));
  }
};

const join = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};

test('streams AAC: plays from the first whole frames, then completes with the full clip', async () => {
  const [a, b, c] = adts(300, 200, 250);
  const all = join(a, b, c);
  // Network chunks split frames in the middle
  const pieces = [all.slice(0, 350), all.slice(350, 600), all.slice(600)];
  const mse = fakeMediaSource();
  const app = loadInterceptor(async () => streamedResponse(pieces), mse);
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();

  assert.deepEqual(types(app.messages).filter((t) => t !== 'PAUSES'), [
    'SYNTHESIZE_REQUEST_INTERCEPTED', 'SYNTHESIZE_REQUEST_STREAMING', 'SYNTHESIZE_REQUEST_COMPLETED',
  ]);
  const buffer = mse.sources[0].buffer;
  assert.equal(buffer.mode, 'sequence');
  // Only whole frames are appended, and together they are the whole clip
  assert.deepEqual(buffer.appended.map((bytes) => bytes.length), [300, 200, 250]);
  assert.ok(mse.sources[0].ended, 'stream ended');
  const audio = app.elements[0];
  assert.equal(audio.dataset.streaming, undefined);
  assert.match(audio.dataset.downloadUrl, /^blob:/);
  assert.equal(app.titlesAtPlay.length, 1, 'played once, from the stream');
  assert.equal((await app.blobs.at(-1).arrayBuffer()).byteLength, all.length, 'full clip kept');
});

test('if MediaSource rejects the stream, the same element plays the full clip', async () => {
  const mse = fakeMediaSource({ failAppend: true });
  const app = loadInterceptor(async () => streamedResponse(adts(300, 200)), mse);
  await app.window.fetch(synthesizeUrl('m1'));
  await setImmediate();

  const audio = app.elements[0];
  assert.equal(app.elements.length, 1);
  assert.equal(audio.src, audio.dataset.downloadUrl, 'switched to the full clip');
  assert.equal(app.titlesAtPlay.length, 1);
  assert.equal(types(app.messages).filter((t) => t !== 'PAUSES').at(-1), 'SYNTHESIZE_REQUEST_COMPLETED');
});

test('closing the player while it streams stops playback but keeps the clip for replay', async () => {
  const mse = fakeMediaSource();
  const app = loadInterceptor(async () => streamedResponse(adts(300, 200, 250, 280, 260)), mse);
  const done = app.window.fetch(synthesizeUrl('m1'));
  while (!types(app.messages).includes('SYNTHESIZE_REQUEST_STREAMING')) await new Promise((r) => setTimeout(r, 1));
  const appendedAtClose = mse.sources[0].buffer.appended.length;
  app.cancel(app.messages[0].requestId);
  await done;
  await settle();

  assert.equal(app.elements.length, 0, 'element removed');
  assert.equal(mse.sources[0].buffer.appended.length, appendedAtClose, 'nothing more fed to the closed player');
  assert.ok(!mse.sources[0].ended, 'stream abandoned');
  app.messages.length = 0;
  app.clickInMessage('m1');
  await app.chatGPTPlays();
  await settle(); // the replay goes through MediaSource
  assert.deepEqual(types(app.messages).filter((t) => t !== 'PAUSES'), ['SYNTHESIZE_REQUEST_INTERCEPTED', 'SYNTHESIZE_REQUEST_COMPLETED']);
});

test('non-AAC audio is not streamed', async () => {
  const mse = fakeMediaSource();
  const app = loadInterceptor(async () => new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'audio/mpeg' } }), mse);
  await app.window.fetch(synthesizeUrl('m1'));
  assert.equal(mse.sources.length, 0);
  assert.deepEqual(types(app.messages).filter((t) => t !== 'PAUSES'), ['SYNTHESIZE_REQUEST_INTERCEPTED', 'SYNTHESIZE_REQUEST_COMPLETED']);
});

test('a clip that finishes downloading before playback starts is announced once', async () => {
  const mse = fakeMediaSource();
  const app = loadInterceptor(async () => streamedResponse(adts(300), 0), mse);
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  assert.deepEqual(types(app.messages).filter((t) => t !== 'PAUSES'), ['SYNTHESIZE_REQUEST_INTERCEPTED', 'SYNTHESIZE_REQUEST_COMPLETED']);
  assert.equal(app.titlesAtPlay.length, 1, 'still plays');
  assert.ok(mse.sources[0].ended);
});

// A decoder that returns the given samples, whatever the bytes
function fakeDecoder(samples, rate = 8000) {
  return class {
    constructor(channels, length, sampleRate) { this.sampleRate = sampleRate; }
    async decodeAudioData() { return { sampleRate: rate, duration: samples.length / rate, getChannelData: () => samples }; }
  };
}

// Speech, silence, speech: tone, quiet, tone
function speechWithPause(rate = 8000) {
  const seg = (seconds, amp) => Array.from({ length: Math.round(seconds * rate) }, (_, i) => amp * Math.sin(i / 3));
  return new Float32Array([...seg(1, 0.5), ...seg(0.4, 0), ...seg(1, 0.5)]);
}

test('after a clip completes, reports where the pauses in the speech are', async () => {
  const app = loadInterceptor(async () => audioResponse(), { OfflineAudioContext: fakeDecoder(speechWithPause()) });
  await app.window.fetch(synthesizeUrl('m1'));
  for (let i = 0; i < 20 && !types(app.messages).includes('PAUSES'); i++) await setImmediate();
  assert.deepEqual(types(app.messages), ['SYNTHESIZE_REQUEST_INTERCEPTED', 'SYNTHESIZE_REQUEST_COMPLETED', 'PAUSES']);
  const [[start, end]] = app.messages.at(-1).pauses;
  assert.ok(Math.abs(start - 1) < 0.02 && Math.abs(end - 1.4) < 0.02, `${start}-${end}`);
});

test('RT-91: a clip superseded before its decode is not analysed (no wasted decodeAudioData)', async () => {
  let decodes = 0;
  class CountingDecoder {
    constructor() {}
    async decodeAudioData() {
      decodes++;
      return { sampleRate: 8000, duration: 1, getChannelData: () => new Float32Array([0, 0, 0]) };
    }
  }
  // No MediaSource: clips take the Blob path, so each reaches reportPauses with
  // the decoder. Two read-alouds start back-to-back (the fetch wrapper sets
  // latestRequestId synchronously), so the first is already superseded by the
  // time its reportPauses runs — its decode must be skipped.
  const app = loadInterceptor(async () => audioResponse(), { OfflineAudioContext: CountingDecoder });
  const p1 = app.window.fetch(synthesizeUrl('m1'));
  const p2 = app.window.fetch(synthesizeUrl('m2')); // supersedes m1 before any reportPauses runs
  await Promise.all([p1, p2]);
  for (let i = 0; i < 40 && decodes < 1; i++) await setImmediate();
  for (let i = 0; i < 10; i++) await setImmediate(); // let any stray (superseded) decode land
  assert.equal(decodes, 1, 'only the current clip is decoded; the superseded one is skipped');
});

test('RT-91: a clip superseded while its blob is read (between the two guards) is not decoded', async () => {
  let decodes = 0;
  class CountingDecoder {
    constructor() {}
    async decodeAudioData() {
      decodes++;
      return { sampleRate: 8000, duration: 1, getChannelData: () => new Float32Array([0, 0, 0]) };
    }
  }
  // Gate the first blob read so reportPauses(m1) is held at `await blob.arrayBuffer()`
  // — past the entry guard — while a second clip supersedes it. The decode must
  // then be skipped by the re-check after the read, not the entry guard.
  const realArrayBuffer = Blob.prototype.arrayBuffer;
  let release;
  const gate = new Promise((r) => (release = r));
  let gated = true;
  Blob.prototype.arrayBuffer = function () {
    if (gated) {
      gated = false;
      return gate.then(() => realArrayBuffer.call(this));
    }
    return realArrayBuffer.call(this);
  };
  try {
    const app = loadInterceptor(async () => audioResponse(), { OfflineAudioContext: CountingDecoder });
    await app.window.fetch(synthesizeUrl('m1')); // reportPauses(m1) passes its entry guard, then blocks on the gated read
    await app.window.fetch(synthesizeUrl('m2')); // m2 becomes latest and decodes (ungated read)
    for (let i = 0; i < 40 && decodes < 1; i++) await setImmediate();
    release(); // let m1's blob read resolve: the re-check must now skip its decode
    for (let i = 0; i < 20; i++) await setImmediate();
    assert.equal(decodes, 1, 'm1, superseded during its blob read, is skipped by the re-check; only m2 decodes');
  } finally {
    Blob.prototype.arrayBuffer = realArrayBuffer;
  }
});

test('without a decoder, an empty pause report is still sent (skips stay exactly 10 seconds)', async () => {
  const app = loadInterceptor(async () => audioResponse());
  await app.window.fetch(synthesizeUrl('m1'));
  await setImmediate();
  // The player needs to know pauses are "known but none", so the Follow button
  // falls back to unavailable instead of waiting (RT-84): one empty PAUSES.
  const pauses = app.messages.filter((m) => m.type === 'PAUSES');
  assert.equal(pauses.length, 1);
  assert.equal(pauses[0].pauses.length, 0, 'an empty pause list');
});

test('a replay from memory also goes through MediaSource (exact seeking), announced like a download', async () => {
  const mse = fakeMediaSource();
  const app = loadInterceptor(async () => streamedResponse(adts(300, 200)), mse);
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  app.messages.length = 0;

  app.clickInMessage('m1');
  await app.chatGPTPlays();
  await settle();
  assert.deepEqual(types(app.messages).filter((t) => t !== 'PAUSES'), ['SYNTHESIZE_REQUEST_INTERCEPTED', 'SYNTHESIZE_REQUEST_COMPLETED']);
  assert.equal(mse.sources.length, 2, 'the replay has its own MediaSource');
  assert.deepEqual(mse.sources[1].buffer.appended.map((b) => b.length), [500], 'whole frames, all at once');
  assert.ok(mse.sources[1].ended);
  assert.match(app.elements[0].dataset.downloadUrl, /^blob:/);
  assert.equal(app.elements[0].dataset.streaming, undefined);
});

test('if streaming fails after the download finished, the same element plays the full clip', async () => {
  const mse = fakeMediaSource();
  const app = loadInterceptor(async () => streamedResponse(adts(300, 200)), mse);
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  const audio = app.elements[0];
  const played = app.titlesAtPlay.length;
  // a late decode/quota error from the source buffer
  (mse.sources[0].buffer.listeners.error ?? []).forEach((f) => f());
  assert.equal(audio.src, audio.dataset.downloadUrl, 'switched to the full clip');
  // The fake element starts paused:false, so the old `|| audio.paused === false`
  // could never fail: assert a real play() on the full clip instead.
  assert.ok(app.titlesAtPlay.length > played, 'resumes playback on the full clip');
});

// A response whose body follows the signal it was fetched with
function abortableResponse(signal, pieces = 4) {
  let i = 0;
  const body = new ReadableStream({
    start(controller) { signal?.addEventListener('abort', () => controller.error(new DOMException('Aborted', 'AbortError'))); },
    async pull(controller) {
      await new Promise((r) => setTimeout(r, 5));
      if (i++ < pieces) controller.enqueue(audioFrame());
      else controller.close();
    },
  });
  return new Response(body, { headers: { 'content-type': 'audio/aac' } });
}

test('switching chats cancels ChatGPT\'s request but our download keeps going (audio keeps playing)', async () => {
  const app = loadInterceptor(async (url, init) => abortableResponse(init?.signal));
  app.window.location.pathname = '/c/one';
  const caller = new AbortController();
  const chatGPT = app.window.fetch(synthesizeUrl('m1'), { signal: caller.signal });
  await new Promise((r) => setTimeout(r, 8));
  app.window.location.pathname = '/c/two'; // the user switched chats
  caller.abort();
  await assert.rejects(chatGPT, (e) => e.name === 'AbortError', 'ChatGPT gets its cancel');
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(types(app.messages).filter((t) => t !== 'PAUSES'), ['SYNTHESIZE_REQUEST_INTERCEPTED', 'SYNTHESIZE_REQUEST_COMPLETED']);
  assert.equal(app.elements.length, 1, 'the clip still plays');
});

test('ChatGPT\'s own Stop on the same page still cancels the download', async () => {
  const app = loadInterceptor(async (url, init) => abortableResponse(init?.signal));
  app.window.location.pathname = '/c/one';
  const caller = new AbortController();
  const chatGPT = app.window.fetch(synthesizeUrl('m1'), { signal: caller.signal });
  await new Promise((r) => setTimeout(r, 8));
  caller.abort();
  await assert.rejects(chatGPT, (e) => e.name === 'AbortError');
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(types(app.messages).at(-1), 'SYNTHESIZE_REQUEST_FAILED');
  assert.equal(app.messages.at(-1).aborted, true);
  assert.equal(app.elements.length, 0);
});

// A response whose body arrives as ADTS frames and errors when its signal aborts
function abortableAdts(signal, frames, delay = 5) {
  let i = 0;
  const body = new ReadableStream({
    start(controller) {
      signal?.addEventListener('abort', () => controller.error(new DOMException('Aborted', 'AbortError')));
    },
    async pull(controller) {
      await new Promise((r) => setTimeout(r, delay));
      if (i < frames.length) controller.enqueue(frames[i++]);
      else controller.close();
    },
  });
  return new Response(body, { headers: { 'content-type': 'audio/aac' } });
}

test('a chat switch mid-MediaSource stream keeps streaming to the same element', async () => {
  const mse = fakeMediaSource();
  const app = loadInterceptor(async (url, init) => abortableAdts(init?.signal, adts(300, 200, 250, 280, 260)), mse);
  app.window.location.pathname = '/c/one';
  const caller = new AbortController();
  const chatGPT = app.window.fetch(synthesizeUrl('m1'), { signal: caller.signal });
  await waitFor(() => types(app.messages).includes('SYNTHESIZE_REQUEST_STREAMING'));
  const elementAtSwitch = app.elements[0];
  const appendedAtSwitch = mse.sources[0].buffer.appended.length;
  app.window.location.pathname = '/c/two'; // the user switched chats while it streamed
  caller.abort();
  await assert.rejects(chatGPT, (e) => e.name === 'AbortError', 'ChatGPT gets its cancel');
  await waitFor(() => types(app.messages).includes('SYNTHESIZE_REQUEST_COMPLETED'));
  await settle();
  assert.equal(app.elements.length, 1, 'the streamed clip keeps playing');
  assert.equal(app.elements[0], elementAtSwitch, 'the same element kept streaming across the switch');
  assert.ok(mse.sources[0].buffer.appended.length > appendedAtSwitch, 'more frames fed after the switch');
  assert.deepEqual(
    mse.sources[0].buffer.appended.map((p) => p.length),
    [300, 200, 250, 280, 260],
    'every frame appended, in order, despite the chat switch',
  );
  assert.ok(mse.sources[0].ended, 'the stream finished despite the chat switch');
  assert.equal(types(app.messages).filter((t) => t !== 'PAUSES').at(-1), 'SYNTHESIZE_REQUEST_COMPLETED');
});

const requestUrl = 'https://chatgpt.com/backend-api/synthesize?message_id=m1&format=aac';

test('a fetch given a Request is reissued with our own signal (its signal is the abort fallback)', async () => {
  // Scenario 1 — chat switch: the caller's abort must NOT reach our download
  {
    let issued;
    const caller = new AbortController();
    // No init: the signal can only come from the Request itself (src ~573 fallback)
    const app = loadInterceptor(async (input, init) => { issued = input; return abortableAdts(init?.signal, adts(300, 200)); });
    app.window.location.pathname = '/c/one';
    const req = new Request(requestUrl, { signal: caller.signal });
    const chatGPT = app.window.fetch(req);
    await waitFor(() => types(app.messages).includes('SYNTHESIZE_REQUEST_INTERCEPTED'));
    app.window.location.pathname = '/c/two';
    caller.abort();
    await assert.rejects(chatGPT, (e) => e.name === 'AbortError');
    assert.ok(issued instanceof Request && issued !== req, 'reissued as a fresh Request, not the caller\'s');
    assert.equal(issued.signal.aborted, false, 'our download signal was not aborted by the chat switch');
    await waitFor(() => types(app.messages).includes('SYNTHESIZE_REQUEST_COMPLETED'));
    // The message id came from the Request URL, so the clip is replayable
    app.messages.length = 0;
    app.clickInMessage('m1');
    await app.chatGPTPlays();
    assert.equal(settled(app).length, 2, 'replayable (message id read from the Request URL)');
  }
  // Scenario 2 — same-page Stop: the caller's abort DOES cancel our download
  {
    let issued;
    const caller = new AbortController();
    const app = loadInterceptor(async (input, init) => { issued = input; return abortableAdts(init?.signal, adts(300, 200)); });
    app.window.location.pathname = '/c/one';
    const chatGPT = app.window.fetch(new Request(requestUrl, { signal: caller.signal }));
    await waitFor(() => types(app.messages).includes('SYNTHESIZE_REQUEST_INTERCEPTED'));
    caller.abort();
    await assert.rejects(chatGPT, (e) => e.name === 'AbortError');
    await waitFor(() => types(app.messages).at(-1) === 'SYNTHESIZE_REQUEST_FAILED');
    assert.equal(issued.signal.aborted, true, 'same-page Stop aborts our download too');
  }
});

test('a fetch whose caller signal is already aborted cancels our download too', async () => {
  const caller = new AbortController();
  caller.abort(); // cancelled before fetch is even called
  const app = loadInterceptor(async (url, init) => {
    if (init?.signal?.aborted) throw init.signal.reason; // the real fetch rejects an aborted signal
    return audioResponse();
  });
  await assert.rejects(
    app.window.fetch(synthesizeUrl('m1'), { signal: caller.signal }),
    (e) => e.name === 'AbortError',
  );
  await settle();
  assert.equal(app.elements.length, 0, 'nothing plays');
  assert.equal(types(app.messages).at(-1), 'SYNTHESIZE_REQUEST_FAILED');
  assert.equal(app.messages.at(-1).aborted, true);
});

test('a media error on the streaming element fails over to the full clip at the same position and speed', async () => {
  const mse = fakeMediaSource();
  const app = loadInterceptor(async () => streamedResponse(adts(300, 200)), mse);
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  const audio = app.elements[0];
  audio.currentTime = 1.5;
  audio.playbackRate = 1.75;
  const played = app.titlesAtPlay.length;
  // The <audio> element itself errors (a decode error) while it still has a src
  audio.dispatch('error');
  assert.equal(audio.src, audio.dataset.downloadUrl, 'switched to the full clip');
  // A real browser resets position and speed when the src changes; playFullClip
  // must put them back once the new clip's metadata loads
  audio.currentTime = 0;
  audio.playbackRate = 1;
  audio.dispatch('loadedmetadata');
  assert.equal(audio.currentTime, 1.5, 'position restored after the swap');
  assert.equal(audio.playbackRate, 1.75, 'speed restored after the swap');
  assert.ok(app.titlesAtPlay.length > played, 'resumes playing');
});

test('a media error after the player closed (src emptied) is not a failover', async () => {
  const mse = fakeMediaSource();
  const app = loadInterceptor(async () => streamedResponse(adts(300, 200)), mse);
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  const audio = app.elements[0];
  const played = app.titlesAtPlay.length;
  audio.src = ''; // closing the player empties the src before the error fires
  audio.dispatch('error');
  assert.equal(audio.src, '', 'no switch to the full clip');
  assert.equal(app.titlesAtPlay.length, played, 'nothing replayed');
});

test('a cached clip larger than one MediaSource piece is replayed in whole-frame pieces', async () => {
  // 80 kB of ADTS frames, above STREAM_PIECE_BYTES (64 KB)
  const frames = adts(...Array(10).fill(8000));
  const all = join(...frames);
  const mse = fakeMediaSource();
  const app = loadInterceptor(async () => streamedResponse([all], 0), mse);
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  app.messages.length = 0;

  app.clickInMessage('m1');
  await app.chatGPTPlays();
  await settle();

  const replay = mse.sources[1].buffer; // the replay gets its own MediaSource
  // 10 frames * 8000 B; a piece is cut on a whole-frame boundary
  // (8 frames = 64,000 B <= 64 KB, then the last 2 frames)
  assert.deepEqual(
    replay.appended.map((piece) => piece.length),
    [8 * 8000, 2 * 8000],
    'split into whole-frame pieces, none over 64 KB',
  );
  assert.equal(
    join(...replay.appended.map((piece) => Uint8Array.from(piece))).length,
    all.length,
    'every frame was appended',
  );
  assert.ok(mse.sources[1].ended, 'the replay stream ended');
});

test('a media error while the clip is paused does not resume it (full clip still swapped in)', async () => {
  const mse = fakeMediaSource();
  const app = loadInterceptor(async () => streamedResponse(adts(300, 200)), mse);
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  const audio = app.elements[0];
  audio.pause(); // the user paused before the decode error
  const played = app.titlesAtPlay.length;
  audio.dispatch('error');
  assert.equal(audio.src, audio.dataset.downloadUrl, 'still swapped to the full clip');
  audio.dispatch('loadedmetadata');
  assert.equal(app.titlesAtPlay.length, played, 'a paused clip is not auto-resumed after the swap');
});

// RT-86: a Stop (abort our download too) is told from a chat switch (keep
// playing) only when BOTH signals agree — the URL is unchanged AND the reply
// is still on the page. When they disagree we keep playing. Relative to the
// old URL-only rule this can only turn a Stop into a switch, never the reverse.
test('RT-86: an abort after the URL changed is a chat switch, even if the reply node is still connected', async () => {
  const app = loadInterceptor(async (url, init) => abortableResponse(init?.signal));
  app.window.location.pathname = '/c/one';
  app.addMessageNode('m1'); // the reply is still connected...
  const caller = new AbortController();
  const chatGPT = app.window.fetch(synthesizeUrl('m1'), { signal: caller.signal });
  await new Promise((r) => setTimeout(r, 8));
  app.window.location.pathname = '/c/two'; // ...but the URL changed
  caller.abort();
  await assert.rejects(chatGPT, (e) => e.name === 'AbortError');
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(types(app.messages).filter((t) => t !== 'PAUSES'), ['SYNTHESIZE_REQUEST_INTERCEPTED', 'SYNTHESIZE_REQUEST_COMPLETED']);
  assert.equal(app.elements.length, 1, 'a URL change means switch: the clip keeps playing');
});

test('RT-86: an abort on the same page with the reply still present is a real Stop', async () => {
  const app = loadInterceptor(async (url, init) => abortableResponse(init?.signal));
  app.window.location.pathname = '/c/one';
  app.addMessageNode('m1'); // reply present, same page → both signals say Stop
  const caller = new AbortController();
  const chatGPT = app.window.fetch(synthesizeUrl('m1'), { signal: caller.signal });
  await new Promise((r) => setTimeout(r, 8));
  caller.abort();
  await assert.rejects(chatGPT, (e) => e.name === 'AbortError');
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(types(app.messages).at(-1), 'SYNTHESIZE_REQUEST_FAILED');
  assert.equal(app.messages.at(-1).aborted, true);
  assert.equal(app.elements.length, 0, 'the clip was cut, as a Stop should');
});

test('RT-86: a Stop still stops after React remounts the reply with the same id', async () => {
  const app = loadInterceptor(async (url, init) => abortableResponse(init?.signal));
  app.window.location.pathname = '/c/one';
  const node = app.addMessageNode('m1');
  const caller = new AbortController();
  const chatGPT = app.window.fetch(synthesizeUrl('m1'), { signal: caller.signal });
  await new Promise((r) => setTimeout(r, 8));
  node.isConnected = false; // the original node was unmounted...
  app.addMessageNode('m1'); // ...and remounted with the same id (still this page)
  caller.abort();
  await assert.rejects(chatGPT, (e) => e.name === 'AbortError');
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(types(app.messages).at(-1), 'SYNTHESIZE_REQUEST_FAILED');
  assert.equal(app.messages.at(-1).aborted, true);
  assert.equal(app.elements.length, 0, 're-queried by id: the remount is the same reply, so a Stop stops it');
});

test('RT-86: an abort after the reply is removed (not remounted) is a chat switch', async () => {
  const app = loadInterceptor(async (url, init) => abortableResponse(init?.signal));
  app.window.location.pathname = '/c/one';
  const node = app.addMessageNode('m1');
  const caller = new AbortController();
  const chatGPT = app.window.fetch(synthesizeUrl('m1'), { signal: caller.signal });
  await new Promise((r) => setTimeout(r, 8));
  node.isConnected = false; // removed, no remount; URL unchanged
  caller.abort();
  await assert.rejects(chatGPT, (e) => e.name === 'AbortError');
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(types(app.messages).filter((t) => t !== 'PAUSES'), ['SYNTHESIZE_REQUEST_INTERCEPTED', 'SYNTHESIZE_REQUEST_COMPLETED']);
  assert.equal(app.elements.length, 1, 'the reply is gone: keep playing');
});

test('RT-161: an abort once ChatGPT has hidden the reply\u2019s chat (kept in the page) is a chat switch', async () => {
  const app = loadInterceptor(async (url, init) => abortableResponse(init?.signal));
  app.window.location.pathname = '/c/one';
  const node = app.addMessageNode('m1');
  const caller = new AbortController();
  const chatGPT = app.window.fetch(synthesizeUrl('m1'), { signal: caller.signal });
  await new Promise((r) => setTimeout(r, 8));
  node.parentElement = { display: 'none', parentElement: null }; // still connected; URL unchanged so far
  node.checkVisibility = () => false;
  caller.abort();
  await assert.rejects(chatGPT, (e) => e.name === 'AbortError');
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(types(app.messages).filter((t) => t !== 'PAUSES'), ['SYNTHESIZE_REQUEST_INTERCEPTED', 'SYNTHESIZE_REQUEST_COMPLETED']);
  assert.equal(app.elements.length, 1, 'its chat is hidden: keep playing');
});

test('RT-86: a Stop followed by a navigation within 500ms warns; a clean Stop is silent', async () => {
  const late = loadInterceptor(async (url, init) => abortableResponse(init?.signal));
  late.window.location.pathname = '/c/one';
  late.addMessageNode('m1');
  const caller1 = new AbortController();
  const f1 = late.window.fetch(synthesizeUrl('m1'), { signal: caller1.signal });
  await new Promise((r) => setTimeout(r, 8));
  caller1.abort(); // same page, reply present → classified as Stop (schedules the 500ms check)
  await assert.rejects(f1, (e) => e.name === 'AbortError');
  late.window.location.pathname = '/c/two'; // the navigation lands just after
  await new Promise((r) => setTimeout(r, 540));
  assert.ok(late.warnings.some((w) => /followed by a page change within 500 ms/.test(w)), late.warnings.join('|'));

  const clean = loadInterceptor(async (url, init) => abortableResponse(init?.signal));
  clean.window.location.pathname = '/c/one';
  clean.addMessageNode('m2');
  const caller2 = new AbortController();
  const f2 = clean.window.fetch(synthesizeUrl('m2'), { signal: caller2.signal });
  await new Promise((r) => setTimeout(r, 8));
  caller2.abort(); // same page, reply stays present
  await assert.rejects(f2, (e) => e.name === 'AbortError');
  await new Promise((r) => setTimeout(r, 540));
  assert.ok(!clean.warnings.some((w) => /followed by a page change within 500 ms/.test(w)), 'a clean Stop is silent');
});

test('RT-90: closing the player aborts a download left detached by a chat switch', async () => {
  const app = loadInterceptor(async (url, init) => abortableResponse(init?.signal, 20));
  app.clock.now = 10000;
  app.window.location.pathname = '/c/one';
  const node = app.addMessageNode('m1');
  const caller = new AbortController();
  const chatGPT = app.window.fetch(synthesizeUrl('m1'), { signal: caller.signal });
  await new Promise((r) => setTimeout(r, 8));
  node.isConnected = false; // chat switch: the download detaches and keeps going
  caller.abort();
  await assert.rejects(chatGPT, (e) => e.name === 'AbortError');
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(!types(app.messages).includes('SYNTHESIZE_REQUEST_COMPLETED'), 'still downloading, detached');
  app.cancel('ra-1'); // the user closes the player
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(types(app.messages).at(-1), 'SYNTHESIZE_REQUEST_FAILED');
  assert.equal(app.messages.at(-1).aborted, true);
  assert.equal(app.blobs.length, 0, 'the detached download was dropped, not cached');
});

test('RT-90: a late stream error after the player cleared the src does not resurrect the clip', async () => {
  const big = join(...adts(...Array(200).fill(6000))); // ~1.2 MB → replayed in several pieces
  const mse = fakeMediaSource();
  const app = loadInterceptor(async () => new Response(big, { headers: { 'content-type': 'audio/aac' } }), mse);
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  app.messages.length = 0;
  app.clickInMessage('m1');
  await app.chatGPTPlays(); // replay through MediaSource
  await settle();
  const audio = app.elements.at(-1);
  const playedBefore = app.titlesAtPlay.length;
  audio.src = ''; // the player closed and cleared the element's src (not yet removed)
  (mse.sources.at(-1).buffer.listeners.error ?? []).forEach((f) => f()); // a late source-buffer error
  assert.equal(audio.src, '', 'no full-clip URL set on the element being torn down');
  assert.equal(app.titlesAtPlay.length, playedBefore, 'did not start playing again');
});

test('RT-68: a decode failure warns once, not once per clip', async () => {
  const Failing = class {
    async decodeAudioData() { throw new Error('decode'); }
  };
  const app = loadInterceptor(async () => audioResponse(), { OfflineAudioContext: Failing });
  await app.window.fetch(synthesizeUrl('m1'));
  await app.window.fetch(synthesizeUrl('m2'));
  for (let i = 0; i < 20; i++) await setImmediate();
  const decodeWarnings = app.warnings.filter((w) => /analyse the clip for pauses/.test(w));
  assert.equal(decodeWarnings.length, 1);
});

test('RT-68: an audio type that cannot be streamed warns once', async () => {
  const app = loadInterceptor(async () => new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'audio/mpeg' } }));
  await app.window.fetch(synthesizeUrl('m1'));
  await app.window.fetch(synthesizeUrl('m2'));
  const streamWarnings = app.warnings.filter((w) => /cannot stream audio\/mpeg/.test(w));
  assert.equal(streamWarnings.length, 1);
});

test('RT-90: closing the player while ChatGPT is still waiting on the same page does not cut it off', async () => {
  const app = loadInterceptor(async (url, init) => abortableResponse(init?.signal, 3));
  const caller = new AbortController();
  const chatGPT = app.window.fetch(synthesizeUrl('m1'), { signal: caller.signal });
  await new Promise((r) => setTimeout(r, 8));
  app.cancel('ra-1'); // the user closes the player, but ChatGPT's request is still live
  const response = await chatGPT; // must resolve with the real audio, not reject
  assert.equal(response.status, 200);
  assert.ok((response.headers.get('content-type') || '').startsWith('audio/'), 'ChatGPT still gets audio');
  await settle();
  assert.ok(types(app.messages).includes('SYNTHESIZE_REQUEST_COMPLETED'));
  // ...and the clip is still cached for replay
  app.messages.length = 0;
  app.clickInMessage('m1');
  await app.chatGPTPlays();
  await settle();
  assert.ok(types(app.messages).includes('SYNTHESIZE_REQUEST_COMPLETED'), 'replayable later');
});

test('RT-68/76: a replay whose saved clip cannot be read fails cleanly and warns (does not throw silently)', async () => {
  const mse = fakeMediaSource();
  const app = loadInterceptor(async () => streamedResponse(adts(300, 200)), mse);
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  // Poison the cached clip so the replay's arrayBuffer() rejects
  const clip = app.blobs.find((b) => typeof b?.arrayBuffer === 'function');
  clip.arrayBuffer = () => Promise.reject(new Error('boom'));
  app.messages.length = 0;
  app.clickInMessage('m1');
  await app.chatGPTPlays();
  await settle();
  assert.equal(types(app.messages).at(-1), 'SYNTHESIZE_REQUEST_FAILED');
  assert.ok(app.warnings.some((w) => /could not replay the saved clip/.test(w)), app.warnings.join('|'));
  assert.equal(app.elements.length, 0, 'the half-made replay element was removed');
});

// ---- Live pause analysis while a fresh clip streams (PAUSES_PARTIAL) ----

// A fake WebCodecs AudioDecoder. Each decoded frame becomes 1024 constant
// samples whose level the test encoded in the frame body (byte 7, 0..255). The
// decoder advances the mocked clock as it works, so the real-time (4/s) post
// throttle lets several posts through in a test, as it would over a real
// download. Real Chrome decoding real AAC (ADTS from macOS `afconvert`) is
// exercised separately by scripts/browser-lane.mjs.
function fakeAudioCodecs(clock, { supported = true, msPerFrame = 30, sampleRate = 24000, format = 'f32-planar', errorOnDecode = false, outputSampleRate } = {}) {
  const outRate = outputSampleRate ?? sampleRate;
  const decoders = [];
  const checkedConfigs = [];
  class FakeEncodedAudioChunk {
    constructor({ type, timestamp, data }) {
      this.type = type;
      this.timestamp = timestamp;
      this.byteLength = data.length;
      this._level = (data[7] ?? 0) / 255; // the amplitude the test put in the frame
    }
  }
  class FakeAudioData {
    constructor(level, timestamp, channelsOut) {
      this.format = format;
      this.sampleRate = outRate;
      this.numberOfFrames = 1024;
      this.numberOfChannels = channelsOut;
      this.timestamp = timestamp;
      if (format.startsWith('s16')) this._samples = new Int16Array(1024).fill(Math.round(level * 32768));
      else this._samples = new Float32Array(1024).fill(level);
    }
    allocationSize() { return this._samples.length * this._samples.BYTES_PER_ELEMENT; }
    copyTo(dest) { dest.set(this._samples); }
    close() { this.closed = true; }
  }
  class FakeAudioDecoder {
    static async isConfigSupported(config) { checkedConfigs.push(config); return { supported, config }; }
    constructor({ output, error }) {
      this.output = output; this.error = error; this.state = 'configured';
      this._channels = 1; decoders.push(this);
    }
    configure(config) { this.config = config; this._channels = config.numberOfChannels ?? 1; }
    decode(chunk) {
      clock.now += msPerFrame; // wall time passes as the stream is decoded
      if (errorOnDecode) { this.error(new Error('decode failed')); return; }
      // A real decoder preserves the chunk's timestamp on its output.
      this.output(new FakeAudioData(chunk._level, chunk.timestamp, this._channels));
    }
    async flush() {}
    close() { this.state = 'closed'; }
  }
  return { AudioDecoder: FakeAudioDecoder, EncodedAudioChunk: FakeEncodedAudioChunk, decoders, checkedConfigs };
}

// Whole 16-byte ADTS frames at 24 kHz mono (sr index 6), each carrying the
// amplitude the fake decoder reads from byte 7.
function adtsFrames(levels, { srIndex = 6, rdb = 0, channelConfig = 1 } = {}) {
  return levels.map((level) => {
    const length = 16;
    const f = new Uint8Array(length);
    f[0] = 0xff;
    f[1] = 0xf1; // MPEG-4, no CRC → a 7-byte header
    f[2] = (1 << 6) | ((srIndex & 15) << 2) | ((channelConfig >> 2) & 1); // profile, sr index, channel MSB
    f[3] = ((channelConfig & 3) << 6) | ((length >> 11) & 3); // channel config LSBs, frame-length high bits
    f[4] = (length >> 3) & 0xff;
    f[5] = ((length & 7) << 5) | 0x1f;
    f[6] = 0xfc | (rdb & 3); // buffer fullness low + number_of_raw_data_blocks_in_frame
    f[7] = level;
    return f;
  });
}

// Loud then silent then loud: two inner pauses the analysis should find, with
// > 3 s of audio up front so posting is allowed (nothing is emitted before 3 s).
const twoPauseFrames = () =>
  adtsFrames([...Array(80).fill(200), ...Array(6).fill(0), ...Array(20).fill(200), ...Array(6).fill(0), ...Array(20).fill(200)]);
// Loud throughout, long enough to cross the 3 s mark and start posting
const loudFrames = (n = 120) => adtsFrames(Array(n).fill(200));

const partialsOf = (app) => app.messages.filter((m) => m.type === 'PAUSES_PARTIAL');

test('live analysis posts PAUSES_PARTIAL that are monotonic, delta-only, and silent for the first 3 s', async () => {
  const clock = { now: 0 };
  const mse = fakeMediaSource();
  const codecs = fakeAudioCodecs(clock);
  const app = loadInterceptor(async () => streamedResponse(twoPauseFrames(), 1), {
    MediaSource: mse.MediaSource,
    AudioDecoder: codecs.AudioDecoder,
    EncodedAudioChunk: codecs.EncodedAudioChunk,
    clock,
  });
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();

  const partials = partialsOf(app);
  assert.ok(partials.length >= 2, `expected several partials, got ${partials.length}`);
  // Nothing before 3 s of audio
  assert.ok(partials.every((p) => p.to >= 3), `a partial was posted before 3 s: ${partials.map((p) => p.to)}`);
  // `to` only ever advances
  for (let i = 1; i < partials.length; i++) {
    assert.ok(partials[i].to >= partials[i - 1].to, `to went backwards: ${partials[i - 1].to} -> ${partials[i].to}`);
  }
  // Delta-only: each closed pause is carried in exactly one post (no repeats)
  const all = partials.flatMap((p) => p.pauses);
  const starts = all.map(([start]) => start);
  assert.equal(new Set(starts).size, starts.length, 'a pause was repeated across posts (not delta-only)');
  assert.ok(all.length >= 2, `expected both pauses to be reported, got ${all.length}`);
  // The decoder was configured for ADTS (no description) at the stream's rate
  const cfg = codecs.checkedConfigs.at(0);
  assert.equal(cfg.codec, 'mp4a.40.2');
  assert.equal(cfg.sampleRate, 24000);
  assert.equal(cfg.numberOfChannels, 1);
  assert.equal(cfg.description, undefined, 'no description → ADTS framing');
});

test('the final whole-clip PAUSES is identical whether or not live analysis ran', async () => {
  const run = async (withAnalysis) => {
    const clock = { now: 0 };
    const codecs = fakeAudioCodecs(clock);
    const app = loadInterceptor(async () => streamedResponse(twoPauseFrames(), 1), {
      MediaSource: fakeMediaSource().MediaSource,
      OfflineAudioContext: fakeDecoder(speechWithPause()),
      clock,
      ...(withAnalysis ? { AudioDecoder: codecs.AudioDecoder, EncodedAudioChunk: codecs.EncodedAudioChunk } : {}),
    });
    await app.window.fetch(synthesizeUrl('m1'));
    for (let i = 0; i < 30 && !types(app.messages).includes('PAUSES'); i++) await setImmediate();
    return app;
  };
  const withAnalysis = await run(true);
  const without = await run(false);
  const finalOf = (app) => JSON.stringify(app.messages.find((m) => m.type === 'PAUSES').pauses);
  assert.equal(finalOf(withAnalysis), finalOf(without), 'the final PAUSES must not change');
  assert.ok(partialsOf(withAnalysis).length > 0, 'analysis ran when the decoder was present');
  assert.equal(partialsOf(without).length, 0, 'no partials without a decoder');
});

test('no partials after the player closes mid-stream', async () => {
  const clock = { now: 0 };
  const mse = fakeMediaSource();
  const codecs = fakeAudioCodecs(clock);
  const app = loadInterceptor(async () => streamedResponse(loudFrames(140), 1), {
    MediaSource: mse.MediaSource,
    AudioDecoder: codecs.AudioDecoder,
    EncodedAudioChunk: codecs.EncodedAudioChunk,
    clock,
  });
  const done = app.window.fetch(synthesizeUrl('m1'));
  await waitFor(() => partialsOf(app).length > 0);
  const before = partialsOf(app).length;
  app.cancel('ra-1'); // the user closes the player while it streams
  await done;
  await settle();
  assert.equal(partialsOf(app).length, before, 'no PAUSES_PARTIAL posted after the player closed');
});

test('no partials after a newer read-aloud supersedes the stream', async () => {
  const clock = { now: 0 };
  const responses = [streamedResponse(loudFrames(140), 1), audioResponse()];
  const codecs = fakeAudioCodecs(clock);
  const app = loadInterceptor(async () => responses.shift(), {
    MediaSource: fakeMediaSource().MediaSource,
    AudioDecoder: codecs.AudioDecoder,
    EncodedAudioChunk: codecs.EncodedAudioChunk,
    clock,
  });
  const first = app.window.fetch(synthesizeUrl('m1'));
  await waitFor(() => partialsOf(app).length > 0);
  const before = partialsOf(app).length;
  await app.window.fetch(synthesizeUrl('m2')); // a newer click supersedes m1
  await first;
  await settle();
  assert.equal(partialsOf(app).length, before, 'the superseded stream stops posting partials');
});

test('the timeline canary stops partials when the buffered end and the appended frames disagree', async () => {
  const clock = { now: 0 };
  // The SourceBuffer reports a buffered end far ahead of the frames appended:
  // the canary (on updateend) trips and stops, so no partials are ever posted.
  const mse = fakeMediaSource({ bufferedEnd: (frames, fs) => frames * fs + 999 });
  const codecs = fakeAudioCodecs(clock);
  const app = loadInterceptor(async () => streamedResponse(loudFrames(140), 1), {
    MediaSource: mse.MediaSource,
    AudioDecoder: codecs.AudioDecoder,
    EncodedAudioChunk: codecs.EncodedAudioChunk,
    clock,
  });
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  assert.ok(types(app.messages).includes('SYNTHESIZE_REQUEST_STREAMING'), 'the clip still streamed and played');
  assert.equal(partialsOf(app).length, 0, 'the canary stopped partials on the mismatch');
});

test('the canary does not trip when the buffered end tracks the appended frames (partials still post)', async () => {
  const clock = { now: 0 };
  const mse = fakeMediaSource(); // default buffered tracks appended frames exactly
  const codecs = fakeAudioCodecs(clock);
  const app = loadInterceptor(async () => streamedResponse(twoPauseFrames(), 1), {
    MediaSource: mse.MediaSource,
    AudioDecoder: codecs.AudioDecoder,
    EncodedAudioChunk: codecs.EncodedAudioChunk,
    clock,
  });
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  assert.ok(partialsOf(app).length > 0, 'a matching buffered end lets partials flow');
});

test('an unsupported decoder config posts no partials and raises no errors', async () => {
  const clock = { now: 0 };
  const mse = fakeMediaSource();
  const codecs = fakeAudioCodecs(clock, { supported: false });
  const app = loadInterceptor(async () => streamedResponse(loudFrames(120), 1), {
    MediaSource: mse.MediaSource,
    AudioDecoder: codecs.AudioDecoder,
    EncodedAudioChunk: codecs.EncodedAudioChunk,
    clock,
  });
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  assert.equal(partialsOf(app).length, 0, 'no partials when the config is unsupported');
  // The clip still played and completed normally (no SYNTHESIZE_REQUEST_FAILED)
  assert.ok(!types(app.messages).includes('SYNTHESIZE_REQUEST_FAILED'));
  assert.equal(types(app.messages).filter((t) => t !== 'PAUSES' && t !== 'PAUSES_PARTIAL').at(-1), 'SYNTHESIZE_REQUEST_COMPLETED');
  assert.equal(codecs.decoders.length, 0, 'the decoder is never constructed for an unsupported config');
});

test('an unexpected sample format fails closed (one warning, no partials)', async () => {
  const clock = { now: 0 };
  const codecs = fakeAudioCodecs(clock, { format: 'u8-planar' }); // a format we do not handle
  const app = loadInterceptor(async () => streamedResponse(loudFrames(120), 1), {
    MediaSource: fakeMediaSource().MediaSource,
    AudioDecoder: codecs.AudioDecoder,
    EncodedAudioChunk: codecs.EncodedAudioChunk,
    clock,
  });
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  assert.equal(partialsOf(app).length, 0, 'no partials for a sample format we do not handle');
  const analysisWarnings = app.warnings.filter((w) => /analyse audio while it streamed/.test(w));
  assert.equal(analysisWarnings.length, 1, 'warned exactly once');
});

test('a replay from memory never posts partials', async () => {
  const clock = { now: 0 };
  const mse = fakeMediaSource();
  const codecs = fakeAudioCodecs(clock);
  const app = loadInterceptor(async () => streamedResponse(loudFrames(120), 1), {
    MediaSource: mse.MediaSource,
    AudioDecoder: codecs.AudioDecoder,
    EncodedAudioChunk: codecs.EncodedAudioChunk,
    clock,
  });
  await app.window.fetch(synthesizeUrl('m1')); // fresh stream: analysis may post
  await settle();
  app.messages.length = 0;
  app.clickInMessage('m1');
  await app.chatGPTPlays(); // replay from memory
  await settle();
  assert.equal(partialsOf(app).length, 0, 'replays take the whole-blob path and post no partials');
  assert.equal(types(app.messages).filter((t) => t !== 'PAUSES').at(-1), 'SYNTHESIZE_REQUEST_COMPLETED');
});

test('analysis is disabled when a frame declares more than one raw data block', async () => {
  const clock = { now: 0 };
  const codecs = fakeAudioCodecs(clock);
  const app = loadInterceptor(async () => streamedResponse(adtsFrames(Array(120).fill(200), { rdb: 1 }), 1), {
    MediaSource: fakeMediaSource().MediaSource,
    AudioDecoder: codecs.AudioDecoder,
    EncodedAudioChunk: codecs.EncodedAudioChunk,
    clock,
  });
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  assert.equal(partialsOf(app).length, 0, 'multiple raw data blocks disable live analysis');
  assert.equal(codecs.decoders.length, 0, 'the decoder is never configured for such a clip');
});

test('the reported partial pause ends land on the clip\'s silences (times, not just counts)', async () => {
  const clock = { now: 0 };
  const mse = fakeMediaSource();
  const codecs = fakeAudioCodecs(clock);
  const app = loadInterceptor(async () => streamedResponse(twoPauseFrames(), 1), {
    MediaSource: mse.MediaSource,
    AudioDecoder: codecs.AudioDecoder,
    EncodedAudioChunk: codecs.EncodedAudioChunk,
    clock,
  });
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  const ends = partialsOf(app).flatMap((p) => p.pauses).map(([, end]) => end);
  // twoPauseFrames at 24 kHz: 80 loud, 6 silent, 20 loud, 6 silent, 20 loud.
  // A frame is 1024/24000 s, so the two silences end at ~3.669 s and ~4.779 s.
  const near = (want) => ends.some((e) => Math.abs(e - want) < 0.08);
  assert.ok(near(3.669), `a pause should end near 3.67 s: ${ends}`);
  assert.ok(near(4.779), `a pause should end near 4.78 s: ${ends}`);
});

test('graded levels: streaming pause ends match the whole-clip findPauses within 20 ms', async () => {
  const clock = { now: 0 };
  // 8 kHz (sr index 11) so g = 1 and the streaming and final paths see the very
  // same samples: a frame is exactly 1024 samples either way. Graded speech
  // levels (not just loud/silent) exercise the 70th-percentile threshold.
  const grade = Array.from({ length: 24 }, (_, i) => 140 + (i % 5) * 20);
  const amps = [...grade, 0, 0, 0, 180, 190, 200, 0, 0, 0, 0, 160, 170, 180, 190];
  const frames = adtsFrames(amps, { srIndex: 11 });
  const samples = new Float32Array(amps.length * 1024);
  amps.forEach((a, i) => samples.fill(a / 255, i * 1024, (i + 1) * 1024));
  const codecs = fakeAudioCodecs(clock, { sampleRate: 8000 });
  const app = loadInterceptor(async () => streamedResponse(frames, 1), {
    MediaSource: fakeMediaSource({ sampleRate: 8000 }).MediaSource,
    OfflineAudioContext: fakeDecoder(samples, 8000),
    AudioDecoder: codecs.AudioDecoder,
    EncodedAudioChunk: codecs.EncodedAudioChunk,
    clock,
  });
  await app.window.fetch(synthesizeUrl('m1'));
  for (let i = 0; i < 40 && !types(app.messages).includes('PAUSES'); i++) await setImmediate();
  await settle();
  const finalEnds = app.messages.find((m) => m.type === 'PAUSES').pauses.map(([, end]) => end);
  const partialEnds = partialsOf(app).flatMap((p) => p.pauses).map(([, end]) => end);
  assert.ok(finalEnds.length >= 2, `expected the final path to find pauses: ${finalEnds}`);
  for (const fe of finalEnds) {
    assert.ok(partialEnds.some((pe) => Math.abs(pe - fe) <= 0.02), `final end ${fe} has no partial within 20 ms: ${partialEnds}`);
  }
  for (const pe of partialEnds) {
    assert.ok(finalEnds.some((fe) => Math.abs(pe - fe) <= 0.02), `partial end ${pe} not in the final list: ${finalEnds}`);
  }
});

test('the 4/s throttle binds: far fewer posts than pauses', async () => {
  const clock = { now: 0 };
  // Many short pauses close in quick succession; the throttle must collapse
  // them into a few delta posts rather than one post each.
  const grade = Array(24).fill(200);
  const bursts = [];
  for (let i = 0; i < 12; i++) bursts.push(0, 0, 0, 200, 200, 200); // silence/ speech pairs → ~12 pauses
  const codecs = fakeAudioCodecs(clock, { msPerFrame: 10 });
  const app = loadInterceptor(async () => streamedResponse(adtsFrames([...grade, ...bursts]), 1), {
    MediaSource: fakeMediaSource().MediaSource,
    AudioDecoder: codecs.AudioDecoder,
    EncodedAudioChunk: codecs.EncodedAudioChunk,
    clock,
  });
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  const posts = partialsOf(app);
  const pauses = posts.flatMap((p) => p.pauses).length;
  assert.ok(pauses >= 6, `expected several pauses reported, got ${pauses}`);
  assert.ok(posts.length <= pauses / 2, `throttle should collapse ${pauses} pauses into far fewer posts, got ${posts.length}`);
});

test('frames split across network chunks are still analysed', async () => {
  const clock = { now: 0 };
  const all = join(...twoPauseFrames());
  const pieces = [];
  for (let at = 0; at < all.length; at += 37) pieces.push(all.slice(at, at + 37)); // 37 ≠ a frame multiple
  const codecs = fakeAudioCodecs(clock);
  const app = loadInterceptor(async () => streamedResponse(pieces, 1), {
    MediaSource: fakeMediaSource().MediaSource,
    AudioDecoder: codecs.AudioDecoder,
    EncodedAudioChunk: codecs.EncodedAudioChunk,
    clock,
  });
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  assert.ok(partialsOf(app).length > 0, 'reassembled frames are analysed despite mid-frame chunk splits');
});

test('s16 decoder output is analysed', async () => {
  const clock = { now: 0 };
  const codecs = fakeAudioCodecs(clock, { format: 's16-planar' });
  const app = loadInterceptor(async () => streamedResponse(twoPauseFrames(), 1), {
    MediaSource: fakeMediaSource().MediaSource,
    AudioDecoder: codecs.AudioDecoder,
    EncodedAudioChunk: codecs.EncodedAudioChunk,
    clock,
  });
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  assert.ok(partialsOf(app).length > 0, 's16 samples are read from plane 0');
});

test('a 48 kHz stream is analysed at its own rate', async () => {
  const clock = { now: 0 };
  const codecs = fakeAudioCodecs(clock, { sampleRate: 48000 });
  const app = loadInterceptor(async () => streamedResponse(adtsFrames(Array(200).fill(200), { srIndex: 3 }), 1), {
    MediaSource: fakeMediaSource({ sampleRate: 48000 }).MediaSource,
    AudioDecoder: codecs.AudioDecoder,
    EncodedAudioChunk: codecs.EncodedAudioChunk,
    clock,
  });
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  assert.ok(partialsOf(app).length > 0, '48 kHz is handled');
  assert.equal(codecs.checkedConfigs.at(0).sampleRate, 48000, 'the decoder is configured for 48 kHz');
});

test('a decoder error-callback fails closed (no partials, one warning, clip still completes)', async () => {
  const clock = { now: 0 };
  const codecs = fakeAudioCodecs(clock, { errorOnDecode: true });
  const app = loadInterceptor(async () => streamedResponse(loudFrames(120), 1), {
    MediaSource: fakeMediaSource().MediaSource,
    AudioDecoder: codecs.AudioDecoder,
    EncodedAudioChunk: codecs.EncodedAudioChunk,
    clock,
  });
  const response = await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  assert.equal(response.status, 200, 'ChatGPT still gets its (silent) response');
  assert.equal(partialsOf(app).length, 0, 'no partials after a decoder error');
  assert.ok(!types(app.messages).includes('SYNTHESIZE_REQUEST_FAILED'), 'the clip is not failed by the analysis');
  assert.ok(types(app.messages).includes('SYNTHESIZE_REQUEST_COMPLETED'));
  assert.equal(app.warnings.filter((w) => /analyse audio while it streamed/.test(w)).length, 1);
});

test('a decode() that throws does not break the download or ChatGPT\'s response', async () => {
  const clock = { now: 0 };
  // A decoder whose decode throws synchronously (a real one can): the analysis
  // must swallow it, not let it escape into the download loop.
  const codecs = fakeAudioCodecs(clock);
  // Decode fine at first (so configure's flush succeeds and frames reach feed
  // while configured), then throw synchronously from a later decode — the
  // throw path that would otherwise escape into the download loop.
  const Throwing = class extends codecs.AudioDecoder {
    constructor(init) { super(init); this._n = 0; }
    decode(chunk) { if (++this._n > 3) throw new Error('decode blew up'); return super.decode(chunk); }
  };
  const app = loadInterceptor(async () => streamedResponse(loudFrames(120), 1), {
    MediaSource: fakeMediaSource().MediaSource,
    AudioDecoder: Throwing,
    EncodedAudioChunk: codecs.EncodedAudioChunk,
    clock,
  });
  const response = await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  assert.equal(response.status, 200, 'ChatGPT still gets its response');
  assert.equal(partialsOf(app).length, 0, 'no partials');
  assert.ok(!types(app.messages).includes('SYNTHESIZE_REQUEST_FAILED'), 'the download is not failed');
  assert.ok(types(app.messages).includes('SYNTHESIZE_REQUEST_COMPLETED'), 'the clip still completes');
});

test('a decoder output at the wrong sample rate fails closed', async () => {
  const clock = { now: 0 };
  // The ADTS header says 24 kHz but the decoder outputs 16 kHz: the shape check
  // must catch the mismatch and stop (our window math would otherwise drift).
  const codecs = fakeAudioCodecs(clock, { outputSampleRate: 16000 });
  const app = loadInterceptor(async () => streamedResponse(loudFrames(120), 1), {
    MediaSource: fakeMediaSource().MediaSource,
    AudioDecoder: codecs.AudioDecoder,
    EncodedAudioChunk: codecs.EncodedAudioChunk,
    clock,
  });
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  assert.equal(partialsOf(app).length, 0, 'no partials when the decoder output rate disagrees');
  assert.equal(app.warnings.filter((w) => /analyse audio while it streamed/.test(w)).length, 1);
});

test('channel configuration 0 (defined elsewhere) disables analysis', async () => {
  const clock = { now: 0 };
  const codecs = fakeAudioCodecs(clock);
  const app = loadInterceptor(async () => streamedResponse(adtsFrames(Array(120).fill(200), { channelConfig: 0 }), 1), {
    MediaSource: fakeMediaSource().MediaSource,
    AudioDecoder: codecs.AudioDecoder,
    EncodedAudioChunk: codecs.EncodedAudioChunk,
    clock,
  });
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  assert.equal(partialsOf(app).length, 0, 'an unexpected channel configuration disables analysis');
  assert.equal(codecs.decoders.length, 0, 'the decoder is never configured');
});

test('44.1 kHz uses exact window seconds, so a late pause end lands on the real time', async () => {
  const clock = { now: 0 };
  // 44.1 kHz: sampleRate / g = 7350, so a 10 ms-ish window is 0.010068 s, not
  // 0.01. A late silence makes the difference between the exact math and a
  // naive /100 exceed 30 ms, so the reported end must use window seconds.
  const rate = 44100;
  const srIndex = 4;
  const speech = Array(96).fill(200); // ~2.23 s
  const amps = [...speech, ...speech, ...Array(8).fill(0), ...Array(20).fill(200)]; // silence ~frames 192..199
  const frames = adtsFrames(amps, { srIndex });
  const codecs = fakeAudioCodecs(clock, { sampleRate: rate });
  const app = loadInterceptor(async () => streamedResponse(frames, 1), {
    MediaSource: fakeMediaSource({ sampleRate: rate }).MediaSource,
    AudioDecoder: codecs.AudioDecoder,
    EncodedAudioChunk: codecs.EncodedAudioChunk,
    clock,
  });
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  const ends = partialsOf(app).flatMap((p) => p.pauses).map(([, end]) => end);
  // The silence ends when speech resumes at frame 200: 200 × 1024 / 44100 ≈ 4.644 s.
  const expected = (200 * 1024) / rate;
  assert.ok(ends.some((e) => Math.abs(e - expected) < 0.03), `a pause should end near ${expected.toFixed(3)} s: ${ends}`);
});

test('the quiet threshold sits ~6% of speech: a 4%-of-speech dip is a pause, a 9% one is not', async () => {
  const clock = { now: 0 };
  const mse = fakeMediaSource();
  const codecs = fakeAudioCodecs(clock);
  // Speech 200/255 ≈ 0.78. Quiet = 6% of the 70th percentile ≈ 0.047. A dip to
  // 4% of speech (byte 8 ≈ 0.031) is below it → a pause; 9% (byte 18 ≈ 0.071)
  // is above it → not a pause. This pins QUIET_RATIO between ~4% and ~9%.
  const loud = Array(80).fill(200);
  const amps = [...loud, ...Array(10).fill(8), ...Array(20).fill(200), ...Array(10).fill(18), ...Array(20).fill(200)];
  const app = loadInterceptor(async () => streamedResponse(adtsFrames(amps), 1), {
    MediaSource: mse.MediaSource,
    AudioDecoder: codecs.AudioDecoder,
    EncodedAudioChunk: codecs.EncodedAudioChunk,
    clock,
  });
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  const ends = partialsOf(app).flatMap((p) => p.pauses).map(([, end]) => end);
  const frame = 1024 / 24000;
  const quietDipEnd = 90 * frame; // the 4% dip ends when speech resumes at frame 90 (~3.84 s)
  assert.ok(ends.some((e) => Math.abs(e - quietDipEnd) < 0.1), `the 4% dip is a pause ending ~${quietDipEnd.toFixed(2)} s: ${ends}`);
  // The 9% dip (frames 110..119, would end ~frame 120 ≈ 5.12 s) must NOT be a pause.
  assert.ok(!ends.some((e) => e > 4.8 && e < 5.4), `the 9% dip must not be a pause: ${ends}`);
});

// ---- Honest failures (RT-96, 99, 100, 109, 110, 111) ----

// A response that delivers the given pieces and then breaks, like a dropped
// connection. `before` runs just ahead of the break, so a test can wait for
// playback to have started first.
function brokenResponse(pieces, { error = new TypeError('network error'), type = 'audio/aac', before } = {}) {
  let i = 0;
  const body = new ReadableStream({
    async pull(controller) {
      await new Promise((r) => setTimeout(r, 2));
      if (i < pieces.length) return controller.enqueue(pieces[i++]);
      await before?.();
      controller.error(error);
    },
  });
  return new Response(body, { headers: { 'content-type': type } });
}
const streamingStarted = (app) => () => waitFor(() => types(app.messages).includes('SYNTHESIZE_REQUEST_STREAMING'));
// The one line the interceptor prints per failed or cancelled read-aloud
const outcomeLines = (app) => app.warnings.filter((w) => /read-aloud (failed|cancelled):/.test(w));
const realAudio = () => new Response(join(...adts(300, 200)), { headers: { 'content-type': 'audio/aac' } });

test('RT-96: a download that breaks after playback started keeps the buffered audio playing and never ends the stream', async () => {
  const mse = fakeMediaSource();
  const error = new TypeError('network error');
  let app;
  app = loadInterceptor(async () => brokenResponse(adts(300, 200, 250), { error, before: () => streamingStarted(app)() }), mse);
  await assert.rejects(app.window.fetch(synthesizeUrl('m1')), (caught) => caught === error, 'ChatGPT sees the failure');
  await settle();

  const audio = app.elements[0];
  assert.equal(app.elements.length, 1, 'the element is kept');
  assert.equal(audio.paused, false, 'and not paused');
  assert.equal(audio.dataset.streaming, 'true', 'still marked as an unfinished stream (no Download)');
  assert.equal(audio.dataset.downloadUrl, undefined, 'the partial clip is never offered for download');
  assert.deepEqual(mse.sources[0].buffer.appended.map((bytes) => bytes.length), [300, 200, 250], 'everything received is buffered');
  assert.ok(!mse.sources[0].ended, 'the stream is never ended, so "ended" cannot fire');
  const failed = app.messages.at(-1);
  assert.equal(failed.type, 'SYNTHESIZE_REQUEST_FAILED');
  assert.equal(failed.buffered, true, 'the player is told audio is still playing');
  assert.notEqual(failed.aborted, true);
  assert.ok(!types(app.messages).includes('SYNTHESIZE_REQUEST_COMPLETED'));

  // The partial clip was not cached: a click on that reply replays nothing
  app.messages.length = 0;
  app.clickInMessage('m1');
  await app.chatGPTPlays();
  assert.equal(app.messages.length, 0, 'not cached');

  // Close in this state removes the element
  app.cancel(audio.dataset.requestId);
  assert.equal(app.elements.length, 0);
  assert.equal(audio.paused, true);
});

test('RT-96: a new read-aloud replaces a clip that is playing out its buffer', async () => {
  const mse = fakeMediaSource();
  let app;
  const responses = [
    () => brokenResponse(adts(300, 200), { before: () => streamingStarted(app)() }),
    () => streamedResponse(adts(300, 200)),
  ];
  app = loadInterceptor(async () => responses.shift()(), mse);
  await assert.rejects(app.window.fetch(synthesizeUrl('m1')));
  const first = app.elements[0];
  await app.window.fetch(synthesizeUrl('m2'));
  await settle();
  assert.equal(app.elements.length, 1);
  assert.equal(app.elements[0].dataset.requestId, 'ra-2');
  assert.equal(first.isConnected, false, 'the played-out clip is gone');
  assert.ok(mse.sources[1].ended, 'the new clip completes normally');
});

test('RT-96: a download that breaks before anything was playable removes the element at once', async () => {
  const mse = fakeMediaSource();
  const app = loadInterceptor(async () => brokenResponse([]), mse);
  await assert.rejects(app.window.fetch(synthesizeUrl('m1')));
  await settle();
  assert.equal(app.elements.length, 0);
  assert.equal(app.messages.at(-1).type, 'SYNTHESIZE_REQUEST_FAILED');
  assert.notEqual(app.messages.at(-1).buffered, true);
});

test('RT-96: a real Stop while the clip streams still removes it (no buffered play-out)', async () => {
  const mse = fakeMediaSource();
  const app = loadInterceptor(async (url, init) => abortableAdts(init?.signal, adts(300, 200, 250, 280, 260)), mse);
  app.window.location.pathname = '/c/one';
  const caller = new AbortController();
  const chatGPT = app.window.fetch(synthesizeUrl('m1'), { signal: caller.signal });
  await waitFor(() => types(app.messages).includes('SYNTHESIZE_REQUEST_STREAMING'));
  caller.abort();
  await assert.rejects(chatGPT, (e) => e.name === 'AbortError');
  await waitFor(() => types(app.messages).includes('SYNTHESIZE_REQUEST_FAILED'));
  assert.equal(app.messages.at(-1).aborted, true);
  assert.notEqual(app.messages.at(-1).buffered, true);
  assert.equal(app.elements.length, 0, 'Stop stops it');
});

// A response whose body (and request) fail with the signal's own reason,
// whatever it is — as fetch does
function reasonedResponse(signal, frames) {
  let i = 0;
  const body = new ReadableStream({
    start(controller) { signal?.addEventListener('abort', () => controller.error(signal.reason)); },
    async pull(controller) {
      await new Promise((r) => setTimeout(r, 5));
      if (i < frames.length) controller.enqueue(frames[i++]);
      else controller.close();
    },
  });
  return new Response(body, { headers: { 'content-type': 'audio/aac' } });
}

test('RT-110: a Stop with a non-default abort reason is still an abort, mid-download and before the response', async () => {
  const mse = fakeMediaSource();
  const app = loadInterceptor(async (url, init) => reasonedResponse(init?.signal, adts(300, 200, 250, 280, 260)), mse);
  app.window.location.pathname = '/c/one';
  const caller = new AbortController();
  const chatGPT = app.window.fetch(synthesizeUrl('m1'), { signal: caller.signal });
  await waitFor(() => types(app.messages).includes('SYNTHESIZE_REQUEST_STREAMING'));
  const reason = new Error('stopped by the user'); // not an AbortError
  caller.abort(reason);
  await assert.rejects(chatGPT, (e) => e === reason, 'ChatGPT gets its own reason back');
  await waitFor(() => types(app.messages).includes('SYNTHESIZE_REQUEST_FAILED'));
  assert.equal(app.messages.at(-1).aborted, true, 'our aborted signal makes it an abort');
  assert.notEqual(app.messages.at(-1).buffered, true);
  assert.equal(app.elements.length, 0);

  // ...and when the request itself has not answered yet
  const early = loadInterceptor((url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason))));
  early.window.location.pathname = '/c/one';
  const caller2 = new AbortController();
  const pending = early.window.fetch(synthesizeUrl('m1'), { signal: caller2.signal });
  caller2.abort('plain string reason');
  await assert.rejects(pending);
  await settle();
  assert.equal(early.messages.at(-1).type, 'SYNTHESIZE_REQUEST_FAILED');
  assert.equal(early.messages.at(-1).aborted, true);
});

test('RT-99: an empty 200, or AAC without a single whole frame, is a failure: not cached, and ChatGPT is told', async () => {
  const cases = [
    ['zero bytes', () => new Response(new Uint8Array(0), { headers: { 'content-type': 'audio/aac' } })],
    ['zero bytes, another audio type', () => new Response(new Uint8Array(0), { headers: { 'content-type': 'audio/mpeg' } })],
    ['no ADTS frame', () => new Response(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]), { headers: { 'content-type': 'audio/aac' } })],
    ['a truncated first frame', () => new Response(adts(300)[0].slice(0, 120), { headers: { 'content-type': 'audio/aac' } })],
  ];
  for (const [name, respond] of cases) {
    for (const mse of [undefined, fakeMediaSource()]) {
      let networkCalls = 0;
      const app = loadInterceptor(async () => { networkCalls++; return respond(); }, mse);
      await assert.rejects(app.window.fetch(synthesizeUrl('m1')), (e) => e.name === 'TypeError', `${name}: ChatGPT's promise rejects`);
      await settle();
      const failed = settled(app).at(-1);
      assert.equal(failed.type, 'SYNTHESIZE_REQUEST_FAILED', name);
      assert.equal(failed.reason, 'empty', name);
      assert.notEqual(failed.aborted, true, name);
      assert.equal(app.elements.length, 0, `${name}: nothing plays`);
      // Not cached: the next click is not a replay...
      app.messages.length = 0;
      app.clickInMessage('m1');
      await app.chatGPTPlays();
      assert.equal(app.messages.length, 0, `${name}: not cached`);
      // ...and since ChatGPT got a rejection it sends a new request, which we pass on once
      assert.equal(networkCalls, 1, `${name}: no request of our own`);
    }
  }
});

test('RT-99: audio that is not AAC needs only to be non-empty', async () => {
  const app = loadInterceptor(async () => new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'audio/mpeg' } }));
  const response = await app.window.fetch(synthesizeUrl('m1'));
  assert.equal(response.status, 200);
  assert.equal(settled(app).at(-1).type, 'SYNTHESIZE_REQUEST_COMPLETED');
});

test('RT-99: AAC behind an ID3 tag, or in an MP4 container, is a clip, not an empty response', async () => {
  // Neither streams (no ADTS frame at the start), but the browser can play the
  // whole file, so it must still reach the player once downloaded
  const id3 = join(new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0]), adts(300)[0]);
  const mp4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20]);
  for (const [name, bytes] of [['ID3', id3], ['MP4', mp4]]) {
    for (const mse of [undefined, fakeMediaSource()]) {
      const app = loadInterceptor(async () => new Response(bytes, { headers: { 'content-type': 'audio/aac' } }), mse);
      const response = await app.window.fetch(synthesizeUrl('m1'));
      await settle();
      assert.equal(response.status, 200, name);
      assert.equal(settled(app).at(-1).type, 'SYNTHESIZE_REQUEST_COMPLETED', name);
      assert.equal(app.elements.length, 1, `${name}: the player has a clip`);
    }
  }
});

test('RT-99: a media error on an element already dropped does not claim a clip is playing instead', async () => {
  // Chrome reports an error on the removed element once its URL is revoked
  const app = loadInterceptor(async () => new Response(new Uint8Array(0), { headers: { 'content-type': 'audio/aac' } }), fakeMediaSource());
  await app.window.fetch(synthesizeUrl('m1')).catch(() => {});
  const dropped = app.lastElement();
  assert.equal(dropped.isConnected, false);
  dropped.error = { code: 4 };
  dropped.dispatch('error');
  assert.equal(outcomeLines(app).length, 1);
  assert.ok(!app.warnings.some((w) => /playing the downloaded clip instead/.test(w)), app.warnings.join('|'));
});

test('RT-99: a clip whose playback fails for good is evicted, so the next click says to reload instead of replaying it', async () => {
  // Blob path (no MediaSource): there is nothing to fall back to
  const app = loadInterceptor(async () => realAudio());
  await app.window.fetch(synthesizeUrl('m1'));
  const audio = app.elements[0];
  audio.error = { code: 4 };
  audio.dispatch('error');
  assert.equal(outcomeLines(app).length, 1, app.warnings.join('|'));
  assert.match(outcomeLines(app)[0], /stage=playback/);
  app.messages.length = 0;
  app.clickInMessage('m1');
  await app.chatGPTPlays();
  assert.deepEqual(types(app.messages), ['REPLAY_UNAVAILABLE'], 'evicted: the player says to reload');

  // MediaSource path: the first error fails over to the full clip (kept); a
  // second error, on the full clip itself, evicts
  const mse = fakeMediaSource();
  const streamed = loadInterceptor(async () => streamedResponse(adts(300, 200)), mse);
  await streamed.window.fetch(synthesizeUrl('m2'));
  await settle();
  const element = streamed.elements[0];
  element.error = { code: 3 };
  element.dispatch('error');
  assert.equal(element.src, element.dataset.downloadUrl, 'failed over to the full clip');
  assert.equal(outcomeLines(streamed).length, 0, 'a failover is not a failed read-aloud');
  element.dispatch('error'); // the full clip cannot be played either
  assert.equal(outcomeLines(streamed).length, 1);
  streamed.messages.length = 0;
  streamed.clickInMessage('m2');
  await streamed.chatGPTPlays();
  assert.deepEqual(types(streamed.messages), ['REPLAY_UNAVAILABLE']);
});

test('RT-99: a media error after the player closed (src emptied) evicts nothing', async () => {
  const app = loadInterceptor(async () => realAudio());
  await app.window.fetch(synthesizeUrl('m1'));
  const audio = app.elements[0];
  audio.src = ''; // the player cleared it while closing
  audio.dispatch('error');
  app.messages.length = 0;
  app.clickInMessage('m1');
  await app.chatGPTPlays();
  assert.deepEqual(types(settled(app)), ['SYNTHESIZE_REQUEST_INTERCEPTED', 'SYNTHESIZE_REQUEST_COMPLETED'], 'still replayable');
});

test('RT-100: every failure prints one line with stage, status, cause, seconds and bytes, and gives the player a fixed reason code', async () => {
  // The request never answers (network error)
  const secret = new TypeError('Failed to fetch https://chatgpt.com/backend-api/synthesize?message_id=m1');
  const offline = loadInterceptor(async () => { throw secret; }, { version: '9.9.9' });
  offline.clock.now = 1000;
  await assert.rejects(offline.window.fetch(synthesizeUrl('m1')));
  assert.equal(outcomeLines(offline).length, 1, offline.warnings.join('|'));
  assert.match(outcomeLines(offline)[0], /read-aloud failed: stage=request cause=TypeError after=0\.0s bytes=0 v9\.9\.9$/);
  assert.equal(offline.messages.at(-1).reason, 'error');

  // Offline has its own code
  const noNet = loadInterceptor(async () => { throw new TypeError('Failed to fetch'); }, { online: false });
  await assert.rejects(noNet.window.fetch(synthesizeUrl('m1')));
  assert.equal(noNet.messages.at(-1).reason, 'offline');
  assert.match(outcomeLines(noNet)[0], /stage=request cause=offline /);

  // HTTP errors pass through untouched; 429 has its own code
  for (const [status, reason] of [[500, 'error'], [429, 'rate-limited'], [401, 'error']]) {
    const response = new Response('nope', { status });
    const app = loadInterceptor(async () => response);
    assert.equal(await app.window.fetch(synthesizeUrl('m1')), response);
    assert.equal(app.messages.at(-1).reason, reason, String(status));
    assert.equal(outcomeLines(app).length, 1);
    assert.match(outcomeLines(app)[0], new RegExp(`stage=response status=${status} cause=http after=0\\.0s bytes=0$`));
  }

  // Not audio
  const json = loadInterceptor(async () => new Response('{}', { headers: { 'content-type': 'application/json; charset=utf-8' } }));
  await json.window.fetch(synthesizeUrl('m1'));
  assert.match(outcomeLines(json)[0], /stage=response status=200 cause=not-audio after=0\.0s bytes=0$/);
  assert.equal(json.messages.at(-1).reason, 'error');

  // The download breaks midway: seconds and bytes say how far it got
  const mse = fakeMediaSource();
  let midway;
  midway = loadInterceptor(
    async () => brokenResponse(adts(300, 200), { before: async () => { await streamingStarted(midway)(); midway.clock.now += 12_340; } }),
    mse,
  );
  await assert.rejects(midway.window.fetch(synthesizeUrl('m1')));
  assert.equal(outcomeLines(midway).length, 1, midway.warnings.join('|'));
  assert.match(outcomeLines(midway)[0], /read-aloud failed: stage=download status=200 cause=TypeError after=12\.3s bytes=500$/);

  // Empty audio
  const empty = loadInterceptor(async () => new Response(new Uint8Array(0), { headers: { 'content-type': 'audio/aac' } }));
  await assert.rejects(empty.window.fetch(synthesizeUrl('m1')));
  assert.match(outcomeLines(empty)[0], /stage=download status=200 cause=empty after=0\.0s bytes=0$/);

  // Nothing page- or network-supplied is printed or posted as a reason: no
  // URL, no id, no error text
  for (const app of [offline, noNet, json, midway, empty]) {
    for (const line of outcomeLines(app)) assert.doesNotMatch(line, /m1|synthesize|https?:|Failed to fetch|message_id/, line);
    assert.ok(['error', 'offline', 'rate-limited', 'empty'].includes(app.messages.at(-1).reason));
  }
});

test('RT-100: a cause that is not a plain error name is never printed', async () => {
  const odd = Object.assign(new Error('x'), { name: 'conversation 1234 "My title"' });
  const app = loadInterceptor(async () => { throw odd; });
  await assert.rejects(app.window.fetch(synthesizeUrl('m1')));
  assert.match(outcomeLines(app)[0], /cause=error /);
  assert.doesNotMatch(outcomeLines(app)[0], /1234|title/);
});

test('RT-111: a same-page abort (Stop) prints one line; a chat switch that keeps playing prints none', async () => {
  const stop = loadInterceptor(async (url, init) => abortableResponse(init?.signal));
  stop.window.location.pathname = '/c/one';
  const caller = new AbortController();
  const chatGPT = stop.window.fetch(synthesizeUrl('m1'), { signal: caller.signal });
  await new Promise((r) => setTimeout(r, 8));
  stop.clock.now += 2500;
  caller.abort();
  await assert.rejects(chatGPT);
  await waitFor(() => types(stop.messages).includes('SYNTHESIZE_REQUEST_FAILED'));
  assert.equal(outcomeLines(stop).length, 1, stop.warnings.join('|'));
  assert.match(outcomeLines(stop)[0], /read-aloud cancelled: stage=download status=200 cause=stop\/AbortError after=2\.5s bytes=\d+$/);

  // A timeout-style reason shows up by name (would settle whether ChatGPT times requests out)
  const timeout = loadInterceptor(async (url, init) => reasonedResponse(init?.signal, adts(300, 200, 250, 280, 260)));
  timeout.window.location.pathname = '/c/one';
  const caller2 = new AbortController();
  const timedOut = timeout.window.fetch(synthesizeUrl('m1'), { signal: caller2.signal });
  await new Promise((r) => setTimeout(r, 8));
  caller2.abort(new DOMException('signal timed out', 'TimeoutError'));
  await assert.rejects(timedOut);
  await waitFor(() => types(timeout.messages).includes('SYNTHESIZE_REQUEST_FAILED'));
  assert.match(outcomeLines(timeout)[0], /read-aloud cancelled: .* cause=stop\/TimeoutError /);

  const switched = loadInterceptor(async (url, init) => abortableResponse(init?.signal));
  switched.window.location.pathname = '/c/one';
  const caller3 = new AbortController();
  const gone = switched.window.fetch(synthesizeUrl('m1'), { signal: caller3.signal });
  await new Promise((r) => setTimeout(r, 8));
  switched.window.location.pathname = '/c/two';
  caller3.abort();
  await assert.rejects(gone);
  await waitFor(() => types(switched.messages).includes('SYNTHESIZE_REQUEST_COMPLETED'));
  assert.equal(outcomeLines(switched).length, 0, switched.warnings.join('|'));
});

test('RT-111: closing the player on a download detached by a chat switch prints one line', async () => {
  const app = loadInterceptor(async (url, init) => abortableResponse(init?.signal, 20));
  app.window.location.pathname = '/c/one';
  const caller = new AbortController();
  const chatGPT = app.window.fetch(synthesizeUrl('m1'), { signal: caller.signal });
  await new Promise((r) => setTimeout(r, 8));
  app.window.location.pathname = '/c/two';
  caller.abort();
  await assert.rejects(chatGPT);
  app.cancel('ra-1');
  await waitFor(() => types(app.messages).includes('SYNTHESIZE_REQUEST_FAILED'));
  assert.equal(outcomeLines(app).length, 1);
  assert.match(outcomeLines(app)[0], /read-aloud cancelled: stage=download status=200 cause=closed\/AbortError /);
});

test('RT-109: no failure makes the extension send the request again, then or later', async () => {
  const neverEnds = () => new Response(new ReadableStream({ start(controller) { controller.enqueue(adts(300)[0]); } }), { headers: { 'content-type': 'audio/aac' } });
  const failures = [
    ['network error', async () => { throw new TypeError('Failed to fetch'); }],
    ['HTTP 500', async () => new Response('nope', { status: 500 })],
    ['HTTP 429', async () => new Response('slow down', { status: 429 })],
    ['HTTP 503', async () => new Response('busy', { status: 503 })],
    ['not audio', async () => new Response('{}', { headers: { 'content-type': 'application/json' } })],
    ['empty audio', async () => new Response(new Uint8Array(0), { headers: { 'content-type': 'audio/aac' } })],
    ['no ADTS frames', async () => new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'audio/aac' } })],
    ['broken midway', async () => brokenResponse(adts(300, 200))],
    ['broken at once', async () => brokenResponse([])],
    ['a body that stalls', async () => neverEnds()],
  ];
  for (const [name, respond] of failures) {
    for (const mse of [undefined, fakeMediaSource()]) {
      let networkCalls = 0;
      const app = loadInterceptor(async (...args) => { networkCalls++; return respond(...args); }, { ...mse, manualTimers: true });
      const outcome = app.window.fetch(synthesizeUrl('m1')).then(() => 'resolved', () => 'rejected');
      // Let it fail (a stalled body never does), then run every timer the
      // interceptor set, as if any amount of time had passed
      await Promise.race([outcome, new Promise((r) => setTimeout(r, 60))]);
      await settle();
      await app.runTimers();
      await settle();
      assert.equal(networkCalls, 1, `${name}: exactly ChatGPT's one request went out`);
    }
  }
});

// ---- Very long clips (RT-101, RT-89) ----
//
// Chrome's SourceBuffer holds a bounded amount of audio (measured: about
// 10.5 MB of ChatGPT-like AAC, 14 minutes). These tests use small frames and a
// small quota at realistic times: 6000 frames (256 s) fit, the clip is 20000
// frames (853 s).

const FRAME_SECONDS = 1024 / 24000;
// Whole ADTS frames that each carry their own number, so a test can tell
// which frame sits where on the fake SourceBuffer's timeline
function numberedFrames(count, size = 20) {
  return adts(...Array(count).fill(size)).map((frame, i) => {
    frame.set([(i >> 16) & 0xff, (i >> 8) & 0xff, i & 0xff], 7);
    return frame;
  });
}
const chunksOf = (frames, perChunk) => {
  const chunks = [];
  for (let at = 0; at < frames.length; at += perChunk) chunks.push(join(...frames.slice(at, at + perChunk)));
  return chunks;
};
const frameAt = (seconds) => Math.floor(seconds / FRAME_SECONDS);
// The frame numbers the fake SourceBuffer holds, as [first, last + 1] runs
const heldRuns = (buffer) => {
  const runs = [];
  for (const at of buffer.positions()) {
    if (runs.length && runs.at(-1)[1] === at) runs.at(-1)[1] = at + 1;
    else runs.push([at, at + 1]);
  }
  return runs;
};
// Move the playhead the way playback or a seek does
const playTo = async (audio, seconds, event = 'timeupdate') => {
  audio.currentTime = seconds;
  audio.dispatch(event);
  for (let i = 0; i < 4; i++) await settle(); // (a refill is a dozen appends, one per turn)
};

// A long clip whose download outruns playback. Timers the interceptor sets
// never run (manualTimers), so nothing here may depend on one: a hidden tab
// with the screen off throttles them.
async function longClip({ total = 20000, quotaFrames = 6000, perChunk = 500, respond, ...options } = {}) {
  const frames = numberedFrames(total);
  let app;
  const mse = fakeMediaSource({ quotaBytes: quotaFrames * 20, playhead: () => app?.lastElement()?.currentTime ?? 0, ...options });
  const chunks = chunksOf(frames, perChunk);
  app = loadInterceptor(async () => (respond ? respond(chunks, () => app, () => mse) : streamedResponse(chunks, 0)), {
    MediaSource: mse.MediaSource,
    manualTimers: true,
  });
  return { app, mse, frames, all: join(...frames) };
}

test('RT-101: a full SourceBuffer is not a stream failure: the rest stays queued and the clip keeps its exact timeline', async () => {
  const { app, mse, all } = await longClip();
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();

  const audio = app.elements[0];
  const source = mse.sources[0];
  const buffer = source.buffer;
  assert.equal(buffer.quotaErrors, 1, 'the full buffer was hit once, not hammered');
  assert.deepEqual(app.warnings.filter((w) => /streaming playback failed/.test(w)), [], 'not treated as a failure');
  assert.notEqual(audio.src, audio.dataset.downloadUrl, 'still playing the stream, not the approximate Blob');
  assert.equal(audio.dataset.approximate, undefined);
  assert.deepEqual(heldRuns(buffer), [[0, 6000]], 'what fits is buffered from the start');
  // The whole clip is known: duration is exact although only a part is buffered
  assert.ok(Math.abs(source.duration - 20000 * FRAME_SECONDS) < 1e-6, `duration ${source.duration}`);
  assert.ok(!source.ended, 'not ended: the last frame is not buffered yet');
  assert.equal(audio.dataset.streaming, undefined, 'the download is complete');
  assert.match(audio.dataset.downloadUrl, /^blob:/);
  assert.equal((await app.blobs.at(-1).arrayBuffer()).byteLength, all.length, 'the full clip is kept for Download and replay');
  const completed = app.messages.find((m) => m.type === 'SYNTHESIZE_REQUEST_COMPLETED');
  assert.ok(completed && completed.approximateTimeline === undefined);

  // Nothing is freed until playback is well past the margin kept for rewinds
  await playTo(audio, 30);
  assert.deepEqual(buffer.removed, [], 'audio just behind the playhead is kept');
  assert.equal(buffer.quotaErrors, 1, 'and no append is retried while there is no room');

  // Playback moves on: the oldest played audio is freed, only as much as the
  // next queued piece needs, and never the minute behind the playhead
  await playTo(audio, 100);
  assert.equal(buffer.removed.length, 1);
  assert.deepEqual(heldRuns(buffer), [[500, 6500]], 'one piece out, one piece in');
  await playTo(audio, 300);
  const [[from, to]] = heldRuns(buffer);
  assert.ok(from * FRAME_SECONDS <= 240 && from * FRAME_SECONDS > 240 - 22, `a minute behind the playhead is kept, and little more once the buffer is full: ${from}`);
  assert.ok(to - from <= 6000 && to - from > 5500, 'the buffer stays as full as it gets');
  assert.deepEqual(buffer.misplaced(), [], 'every frame sits at its own time');
  assert.equal(buffer.quotaErrors, 1);
  assert.deepEqual(app.warnings, []);
});

test('RT-101: an append that starts before the last one\'s updateend is heard does not upset the timeline check', async () => {
  // Chrome clears `updating` before it delivers updateend, so with a fast
  // download the next append is already under way when updateend arrives:
  // the frames counted then run ahead of the buffered end.
  const clock = { now: 0 };
  const codecs = fakeAudioCodecs(clock);
  const frames = numberedFrames(20000);
  const chunks = chunksOf(frames, 500);
  let controller;
  let sent = 0;
  const body = new ReadableStream({ start(c) { controller = c; c.enqueue(chunks[sent++]); } });
  let app;
  const mse = fakeMediaSource({
    quotaBytes: 6000 * 20,
    playhead: () => app?.lastElement()?.currentTime ?? 0,
    // the next network chunk lands exactly in the gap
    betweenUpdates: () => {
      if (sent < chunks.length) controller.enqueue(chunks[sent++]);
      else if (sent++ === chunks.length) controller.close();
    },
  });
  app = loadInterceptor(async () => new Response(body, { headers: { 'content-type': 'audio/aac' } }), {
    MediaSource: mse.MediaSource,
    AudioDecoder: codecs.AudioDecoder,
    EncodedAudioChunk: codecs.EncodedAudioChunk,
    clock,
    manualTimers: true,
  });
  const done = app.window.fetch(synthesizeUrl('m1'));
  // (a full buffer stops the appends that drive this download: play on)
  const feed = async () => {
    for (let turns = 0; sent <= chunks.length; turns++) {
      assert.ok(turns < 200, 'the download stopped being fed');
      const audio = app.lastElement();
      if (audio) await playTo(audio, audio.currentTime + 30);
      else await settle();
    }
  };
  await Promise.all([done, feed()]);
  await settle();
  const buffer = mse.sources[0].buffer;
  assert.ok(buffer.frames > 6000 && buffer.positions().length <= 6000, 'the buffer filled up and was fed on');
  assert.deepEqual(app.warnings, [], 'neither a stream failure nor a tripped canary');
  assert.notEqual(app.elements[0].src, app.elements[0].dataset.downloadUrl);
  assert.deepEqual(buffer.misplaced(), []);
  assert.ok(partialsOf(app).length > 0, 'the live analysis kept posting');
});

test('RT-101: seeking back into freed audio puts it back at its exact time', async () => {
  const { app, mse } = await longClip();
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  const audio = app.elements[0];
  const buffer = mse.sources[0].buffer;
  await playTo(audio, 200);
  assert.ok(heldRuns(buffer)[0][0] > frameAt(100), 'the start of the clip was freed');

  await playTo(audio, 10, 'seeking');
  assert.deepEqual(buffer.removed.at(-1), [0, Infinity], 'the far-away run is dropped');
  assert.equal(buffer.offsets.at(-1), 0, 'placed by timestampOffset');
  assert.deepEqual(heldRuns(buffer), [[0, 6000]], 'buffered again, as far as fits');
  assert.deepEqual(buffer.misplaced(), [], 'every frame sits at its own time');

  // Mid-clip: the new run starts a minute before the target, so rewinds
  // right after a seek need nothing
  await playTo(audio, 400, 'seeking');
  const anchor = frameAt(400 - 60);
  assert.ok(Math.abs(buffer.offsets.at(-1) - anchor * FRAME_SECONDS) < 1e-9, 'placed by timestampOffset');
  assert.deepEqual(heldRuns(buffer), [[anchor, 13500]], 'as many whole pieces as fit');
  assert.deepEqual(buffer.misplaced(), [], 'every frame sits at its own time');
  const appends = buffer.appended.length;
  const removes = buffer.removed.length;
  for (const to of [390, 380, 370, 345]) await playTo(audio, to, 'seeking');
  assert.equal(buffer.appended.length, appends, 'rewinds inside the margin are already buffered');
  assert.equal(buffer.removed.length, removes);
  assert.deepEqual(app.warnings, []);
});

test('RT-101: going back to the very start, or to the same spot twice, buffers it again each time', async () => {
  const { app, mse } = await longClip();
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  const audio = app.elements[0];
  const buffer = mse.sources[0].buffer;
  // No seek yet: just play until the start has been freed, then Home
  for (let at = 100; at <= 500; at += 100) await playTo(audio, at);
  assert.ok(heldRuns(buffer)[0][0] > frameAt(300), 'the start was freed');
  await playTo(audio, 0, 'seeking');
  assert.deepEqual(heldRuns(buffer), [[0, 6000]]);

  // To 400 s, play on until that is freed, and back to exactly 400 s
  await playTo(audio, 400, 'seeking');
  for (let at = 500; at <= 800; at += 100) await playTo(audio, at);
  assert.ok(heldRuns(buffer)[0][0] > frameAt(400));
  await playTo(audio, 400, 'seeking');
  assert.equal(heldRuns(buffer)[0][0], frameAt(340));
  assert.deepEqual(buffer.misplaced(), []);
  assert.deepEqual(app.warnings, []);
});

test('RT-101: seeking ahead of the buffer, playing to the end, and seeking back after the end', async () => {
  const { app, mse } = await longClip();
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  const audio = app.elements[0];
  const source = mse.sources[0];
  const buffer = source.buffer;
  const duration = 20000 * FRAME_SECONDS;

  // Ahead of everything buffered, but downloaded: starts a new run there
  await playTo(audio, 700, 'seeking');
  assert.deepEqual(heldRuns(buffer), [[frameAt(700 - 60), 20000]], 'buffered from a minute before the target to the last frame');
  assert.deepEqual(buffer.misplaced(), []);
  assert.ok(source.ended, 'the last frame is in: the stream ends, so "ended" can fire');
  assert.equal(source.endings, 1);
  assert.ok(Math.abs(source.duration - duration) < 1e-6);

  // After the end: back to the start, which is long gone
  await playTo(audio, duration, 'timeupdate');
  await playTo(audio, 0, 'seeking');
  assert.deepEqual(heldRuns(buffer), [[0, 6000]]);
  assert.deepEqual(buffer.misplaced(), []);
  assert.ok(!source.ended, 'reopened: its last frame is not buffered');
  assert.ok(Math.abs(source.duration - duration) < 1e-6, 'the duration stays');

  // And to the end again
  await playTo(audio, duration - 5, 'seeking');
  assert.ok(source.ended);
  assert.equal(source.endings, 2);
  assert.deepEqual(buffer.misplaced(), []);
  assert.deepEqual(app.warnings, []);
});

test('RT-101: audio Chrome evicted by itself (a download as fast as playback) is put back on a seek', async () => {
  // Playback keeps pace with the download, so Chrome frees played audio by
  // itself and never reports a full buffer
  const paced = (chunks, app, mse) => {
    let i = 0;
    return new Response(new ReadableStream({
      async pull(controller) {
        await new Promise((r) => setTimeout(r, 0));
        // The next chunk arrives once the last one is buffered, and the
        // playhead follows 1000 frames (43 s) behind the buffered end
        const buffer = mse().sources[0]?.buffer;
        if (buffer && i > 0) await waitFor(() => buffer.positions().at(-1) === i * 500 - 1);
        const audio = app().lastElement();
        if (audio) audio.currentTime = Math.max(0, i * 500 - 1000) * FRAME_SECONDS;
        if (i < chunks.length) controller.enqueue(chunks[i++]);
        else controller.close();
      },
    }), { headers: { 'content-type': 'audio/aac' } });
  };
  const { app, mse } = await longClip({ respond: paced });
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  const audio = app.elements[0];
  const source = mse.sources[0];
  const buffer = source.buffer;
  assert.equal(buffer.quotaErrors, 0);
  const [[from, to]] = heldRuns(buffer);
  assert.equal(to, 20000);
  assert.ok(from >= 14000 && from < 14050, `only the last part is still buffered, but as much of it as fits: ${from}`);
  assert.ok(source.ended);

  await playTo(audio, 500, 'seeking');
  assert.deepEqual(heldRuns(buffer)[0][0], frameAt(500 - 60), 'buffered again around the target: Chrome was not left to eat the margin');
  assert.equal(heldRuns(buffer).length, 1);
  assert.equal(buffer.quotaErrors, 0);
  assert.deepEqual(buffer.misplaced(), []);
  assert.ok(Math.abs(source.duration - 20000 * FRAME_SECONDS) < 1e-6 || Number.isNaN(source.duration), 'the duration is not shortened');
  assert.deepEqual(app.warnings, []);
});

test('RT-101: a download that breaks with pieces still queued plays everything that arrived (RT-96)', async () => {
  let started;
  const { app, mse } = await longClip({
    respond: (chunks, app) => brokenResponse(chunks.slice(0, 30), { before: () => started(app()) }),
  });
  started = (theApp) => streamingStarted(theApp)();
  await assert.rejects(app.window.fetch(synthesizeUrl('m1')));
  await settle();
  const audio = app.elements[0];
  const source = mse.sources[0];
  const buffer = source.buffer;
  assert.equal(app.messages.at(-1).type, 'SYNTHESIZE_REQUEST_FAILED');
  assert.equal(app.messages.at(-1).buffered, true);
  assert.deepEqual(heldRuns(buffer), [[0, 6000]], '15000 frames arrived, 6000 fit');

  for (let at = 100; at <= 15000 * FRAME_SECONDS; at += 50) await playTo(audio, at);
  assert.equal(heldRuns(buffer).length, 1);
  assert.equal(heldRuns(buffer)[0][1], 15000, 'the queued pieces went in as playback advanced');
  assert.deepEqual(buffer.misplaced(), []);
  assert.ok(!source.ended, 'never ended, so "ended" cannot fire for a clip that was cut short');
  assert.ok(Number.isNaN(source.duration), 'and no final duration is claimed');
  assert.equal(audio.dataset.streaming, 'true');
  assert.equal(audio.dataset.downloadUrl, undefined);
  assert.deepEqual(app.warnings.filter((w) => /streaming playback failed/.test(w)), []);
});

test('RT-101: a seek ahead of the download waits for it, then plays from there', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const gated = (chunks) => {
    let i = 0;
    return new Response(new ReadableStream({
      async pull(controller) {
        await new Promise((r) => setTimeout(r, 0));
        if (i === 20) await gate; // half the clip, then a wait
        if (i < chunks.length) controller.enqueue(chunks[i++]);
        else controller.close();
      },
    }), { headers: { 'content-type': 'audio/aac' } });
  };
  const { app, mse } = await longClip({ respond: gated });
  const done = app.window.fetch(synthesizeUrl('m1'));
  await waitFor(() => mse.sources[0]?.buffer?.quotaErrors === 1);
  await settle();
  const audio = app.elements[0];
  const buffer = mse.sources[0].buffer;
  // 10000 frames have arrived (427 s); the listener jumps to 600 s
  await playTo(audio, 600, 'seeking');
  assert.equal(heldRuns(buffer).at(-1)[1], 10000, 'meanwhile everything that arrived goes in, so the player sees it arriving (RT-128)');
  assert.equal(audio.currentTime, 600, 'the playhead waits where it was put');
  release();
  await done;
  await settle();
  const [[from, to]] = heldRuns(buffer);
  assert.ok(from <= frameAt(600 - 60) && to > frameAt(600 + 60), `once it arrives, it is buffered around the target: ${from}-${to}`);
  assert.deepEqual(buffer.misplaced(), []);
  assert.ok(!mse.sources[0].ended, 'the last frame is not buffered yet');
  assert.deepEqual(app.warnings, []);
});

test('RT-128: a seek to the very end of a complete long clip buffers its last frames and ends it', async () => {
  const { app, mse } = await longClip();
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  const source = mse.sources[0];
  assert.ok(!heldRuns(source.buffer).some(([, to]) => to === 20000), 'the end is not buffered yet');
  await playTo(app.elements[0], 20000 * FRAME_SECONDS, 'seeking'); // one frame past the last
  assert.equal(heldRuns(source.buffer).at(-1)[1], 20000, 'the last frame is buffered');
  assert.ok(source.ended, 'so the element can end');
  assert.deepEqual(source.buffer.misplaced(), []);
});

// A long clip's first read-aloud broke off; the next one waits at `place`.
// The server sends `first` chunks, then the rest when told to.
async function resumedLongClip(place, first) {
  let request = 0;
  let sendRest;
  const rest = new Promise((resolve) => (sendRest = resolve));
  const { app, mse } = await longClip({
    respond: (chunks, getApp) => {
      if (++request === 1) return brokenResponse(adts(300, 200), { before: () => streamingStarted(getApp())() });
      let at = 0;
      const body = new ReadableStream({
        async pull(controller) {
          if (at === first) await rest;
          if (at < chunks.length) controller.enqueue(chunks[at++]);
          else controller.close();
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'audio/aac' } });
    },
  });
  await assert.rejects(app.window.fetch(synthesizeUrl('m1')));
  await settle();
  app.cancel('ra-1');
  app.post('RESUME_PLACE', { requestId: 'ra-1', time: place });
  const done = app.window.fetch(synthesizeUrl('m1'));
  for (let i = 0; i < 40; i++) await settle();
  return { app, mse, buffer: mse.sources.at(-1).buffer, audio: app.elements[0], finish: async () => { sendRest(); await done; await settle(); } };
}

test('RT-128: while a resume waits beyond a full buffer, audio keeps arriving; Home then plays from the start', async () => {
  const { audio, buffer, finish } = await resumedLongClip(600, 24); // 12000 of 20000 frames: 512 s
  assert.equal(audio.currentTime, 600, 'still waiting at the place');
  assert.equal(heldRuns(buffer).at(-1)[1], 12000, 'everything received went in, so the player sees it arriving');
  assert.ok(!buffer.positions().includes(0), 'the start was freed to make room');

  await playTo(audio, 0, 'seeking');
  assert.equal(heldRuns(buffer)[0][0], 0, 'the start is buffered again');
  assert.deepEqual(buffer.misplaced(), []);
  await finish();
  assert.equal(audio.currentTime, 0, 'and the user stays there');
});

test('RT-129: when a long download breaks off, the element says how much arrived, and freed audio still comes back', async () => {
  const { app, mse } = await longClip({
    respond: (chunks, getApp) => brokenResponse(chunks.slice(0, 24), { before: () => streamingStarted(getApp())() }),
  });
  await assert.rejects(app.window.fetch(synthesizeUrl('m1')));
  await settle();
  const audio = app.elements[0];
  const { buffer } = mse.sources[0];
  assert.ok(Math.abs(Number(audio.dataset.arrived) - 12000 * FRAME_SECONDS) < 1e-6, `arrived ${audio.dataset.arrived}`);
  await playTo(audio, 300);
  assert.ok(!buffer.positions().includes(0));
  await playTo(audio, 0, 'seeking');
  assert.ok(buffer.positions().includes(0), 'the start is buffered again');
  await playTo(audio, 500, 'seeking');
  assert.equal(heldRuns(buffer).at(-1)[1], 12000, 'and so is the end of what arrived');
});

test('RT-101: Close, or a newer read-aloud, stops feeding a long clip', async () => {
  const { app, mse } = await longClip();
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  const audio = app.elements[0];
  const buffer = mse.sources[0].buffer;
  const appends = buffer.appended.length;
  app.cancel(audio.dataset.requestId);
  await playTo(audio, 100);
  await playTo(audio, 10, 'seeking');
  assert.equal(buffer.appended.length, appends);
  assert.deepEqual(buffer.removed, []);

  // A newer read-aloud replaces a long clip that is still being fed
  const second = await longClip();
  await second.app.window.fetch(synthesizeUrl('m1'));
  await settle();
  const first = second.app.elements[0];
  const firstBuffer = second.mse.sources[0].buffer;
  const fed = firstBuffer.appended.length;
  await second.app.window.fetch(synthesizeUrl('m2'));
  await settle();
  assert.equal(first.isConnected, false);
  await playTo(first, 100);
  await playTo(first, 10, 'seeking');
  assert.equal(firstBuffer.appended.length, fed);
  assert.deepEqual(firstBuffer.removed, []);
});

test('RT-101: a chat switch keeps a long clip playing and fed', async () => {
  const { app, mse } = await longClip({
    respond: (chunks) => streamedResponse(chunks, 0),
  });
  app.window.location.pathname = '/c/one';
  const node = app.addMessageNode('m1');
  const caller = new AbortController();
  const chatGPT = app.window.fetch(synthesizeUrl('m1'), { signal: caller.signal });
  await waitFor(() => types(app.messages).includes('SYNTHESIZE_REQUEST_STREAMING'));
  app.window.location.pathname = '/c/two';
  node.isConnected = false;
  caller.abort();
  await assert.rejects(chatGPT, (e) => e.name === 'AbortError');
  await waitFor(() => types(app.messages).includes('SYNTHESIZE_REQUEST_COMPLETED'));
  await settle();
  const audio = app.elements[0];
  const buffer = mse.sources[0].buffer;
  assert.deepEqual(heldRuns(buffer), [[0, 6000]]);
  await playTo(audio, 100);
  assert.deepEqual(heldRuns(buffer), [[500, 6500]], 'still fed after the switch');
});

test('RT-101: a piece that cannot fit even in an empty SourceBuffer still fails over to the full clip', async () => {
  const { app, mse } = await longClip({ total: 2000, quotaFrames: 100 });
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  const audio = app.elements[0];
  assert.equal(mse.sources[0].buffer.quotaErrors, 1);
  assert.equal(app.warnings.filter((w) => /streaming playback failed \(QuotaExceededError/.test(w)).length, 1);
  assert.equal(audio.src, audio.dataset.downloadUrl, 'switched to the full clip');
  assert.equal(audio.dataset.approximate, 'true');
});

test('RT-101: when frames do not land where they are expected, a full SourceBuffer fails over as before', async () => {
  // Exact re-appending needs every frame to be 1024 samples long. If the
  // buffered end says otherwise, nothing is ever placed by time.
  const { app, mse } = await longClip({ bufferedEnd: (frames, fs) => frames * fs * 2 });
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  const audio = app.elements[0];
  const buffer = mse.sources[0].buffer;
  assert.equal(app.warnings.filter((w) => /streaming playback failed \(QuotaExceededError/.test(w)).length, 1);
  assert.equal(audio.src, audio.dataset.downloadUrl, 'switched to the full clip');
  assert.deepEqual(buffer.removed, []);
  assert.deepEqual(buffer.offsets, []);
});

test('RT-101: when frames do not land where they are expected, freed audio is never placed by time: a seek back plays the full clip', async () => {
  // Chrome frees the start by itself (the download keeps pace with playback),
  // so no append is ever refused; the buffered end is 5 s off what the frame
  // count says, so audio must not be placed by time.
  const paced = (chunks, app, mse) => {
    let i = 0;
    return new Response(new ReadableStream({
      async pull(controller) {
        await new Promise((r) => setTimeout(r, 0));
        const buffer = mse().sources[0]?.buffer;
        if (buffer && i > 0) await waitFor(() => buffer.positions().at(-1) === i * 500 - 1);
        const audio = app().lastElement();
        if (audio) audio.currentTime = Math.max(0, i * 500 - 1000) * FRAME_SECONDS;
        if (i < chunks.length) controller.enqueue(chunks[i++]);
        else controller.close();
      },
    }), { headers: { 'content-type': 'audio/aac' } });
  };
  const { app, mse } = await longClip({ respond: paced, bufferedEnd: (frames, fs) => frames * fs + 5 });
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  const audio = app.elements[0];
  const buffer = mse.sources[0].buffer;
  assert.deepEqual(app.warnings.filter((w) => /streaming playback failed/.test(w)), [], 'it streamed to the end');
  assert.ok(heldRuns(buffer)[0][0] > 10000, 'the start was freed');

  await playTo(audio, 5, 'seeking');
  assert.deepEqual(buffer.offsets, [], 'nothing was placed by time');
  assert.equal(app.warnings.filter((w) => /streaming playback failed \(freed audio cannot be buffered again\)/.test(w)).length, 1);
  assert.equal(audio.src, audio.dataset.downloadUrl, 'the full clip plays instead');
  assert.equal(audio.dataset.approximate, 'true');
});

test('RT-101: a trailing partial frame is kept in the saved clip but never fed to MediaSource', async () => {
  const frames = numberedFrames(6);
  const tail = frames[5].slice(0, 12); // the download ends mid-frame
  const all = join(...frames.slice(0, 5), tail);
  const mse = fakeMediaSource();
  const app = loadInterceptor(async () => streamedResponse([all.slice(0, 50), all.slice(50)], 0), mse);
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  assert.deepEqual(mse.sources[0].buffer.appended.flatMap((bytes) => framesIn(bytes).map((f) => f.id)), [0, 1, 2, 3, 4]);
  assert.equal(mse.sources[0].buffer.appended.reduce((n, bytes) => n + bytes.length, 0), 100, 'whole frames only');
  assert.ok(mse.sources[0].ended);
  assert.deepEqual([...new Uint8Array(await app.blobs.at(-1).arrayBuffer())], [...all], 'the saved clip is byte-identical');
});

test('RT-101: the saved clip is byte-identical when the stream stops being ADTS partway', async () => {
  const head = join(...numberedFrames(40));
  const junk = new Uint8Array(70 * 1024).fill(7); // more than MAX_UNFRAMED_BYTES without a frame
  const more = join(...numberedFrames(10));
  const all = join(head, junk, more);
  const pieces = [all.slice(0, 500), all.slice(500, 30000), all.slice(30000, 60000), all.slice(60000)];
  const mse = fakeMediaSource();
  const app = loadInterceptor(async () => streamedResponse(pieces, 0), mse);
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  const saved = new Uint8Array(await app.blobs.at(-1).arrayBuffer());
  assert.equal(saved.length, all.length);
  assert.ok(saved.every((byte, i) => byte === all[i]), 'byte-identical');
  assert.equal(app.elements[0].src, app.elements[0].dataset.downloadUrl, 'the full clip plays instead');
});

test('RT-89: a replay larger than 10 MB goes through MediaSource too, with an exact timeline', async () => {
  const MB = 1024 * 1024;
  const frames = numberedFrames(1400, 8000); // 11.2 MB, 59.7 s
  const all = join(...frames);
  let app;
  const mse = fakeMediaSource({ quotaBytes: 10 * MB, playhead: () => app?.lastElement()?.currentTime ?? 0 });
  app = loadInterceptor(async () => new Response(all, { headers: { 'content-type': 'audio/aac' } }), {
    MediaSource: mse.MediaSource,
    OfflineAudioContext: fakeDecoder(speechWithPause()),
  });
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  app.messages.length = 0;
  app.clickInMessage('m1');
  await app.chatGPTPlays(); // replay the big clip
  await waitFor(() => types(app.messages).includes('PAUSES'));
  await settle();

  assert.equal(mse.sources.length, 2, 'the replay has its own MediaSource');
  const audio = app.elements.at(-1);
  const source = mse.sources[1];
  const buffer = source.buffer;
  const completed = app.messages.find((m) => m.type === 'SYNTHESIZE_REQUEST_COMPLETED');
  assert.equal(completed.approximateTimeline, undefined, 'the timeline is exact');
  await waitFor(() => buffer.quotaErrors === 1); // fed until it is full
  await settle();
  assert.equal(audio.dataset.approximate, undefined);
  assert.notEqual(audio.src, audio.dataset.downloadUrl);
  assert.deepEqual(app.warnings, []);
  assert.equal(buffer.quotaErrors, 1);
  assert.ok(buffer.appended.every((piece) => piece.length <= 64 * 1024), 'fed in small pieces, so one fits as soon as a little is freed');
  assert.equal(heldRuns(buffer).length, 1);
  assert.equal(heldRuns(buffer)[0][0], 0);
  assert.ok(Math.abs(source.duration - 1400 * FRAME_SECONDS) < 1e-6, 'the full duration is known');
  // Playing on feeds the rest; the stream ends on the last frame
  for (let at = 20; at < 60; at += 5) await playTo(audio, at);
  await waitFor(() => source.ended);
  assert.equal(heldRuns(buffer).at(-1)[1], 1400);
  assert.deepEqual(buffer.misplaced(), []);
  assert.ok(source.ended);
});

// ---- RT-102: the silent clip we hand ChatGPT, and clicks on other replies ----

// A is saved and B is downloading (ChatGPT's playback is left to each test)
async function savedAndDownloading() {
  const slow = slowAudio();
  const responses = [audioResponse(), slow.response];
  const app = loadInterceptor(async () => responses.shift(), { playsResponses: false });
  await app.window.fetch(synthesizeUrl('a'));
  await app.chatGPTPlays(); // ChatGPT plays A's silent clip
  const b = app.window.fetch(synthesizeUrl('b'));
  await setImmediate();
  const deliver = async () => { slow.release(); await b; app.messages.length = 0; };
  const replays = () => types(settled(app)).filter((type) => type === 'SYNTHESIZE_REQUEST_INTERCEPTED').length;
  return { app, deliver, replays };
}

test('RT-102: ChatGPT playing the silent clip we just returned does not use up a click on another reply', async () => {
  // Copy in A while B downloads; then B's silent clip is played
  const { app, deliver, replays } = await savedAndDownloading();
  app.clickInMessage('a');
  await deliver();
  await app.chatGPTPlays();
  assert.equal(replays(), 0, 'A does not replace B');
  assert.equal(app.elements[0].dataset.requestId, 'ra-2', 'B is still the clip');
  // ...and the click does not linger: a second later, other audio starts nothing
  app.clock.now += 1001;
  await app.chatGPTPlays({ duration: 30 });
  assert.equal(replays(), 0);
});

test('RT-102: a click after the download completed, but before ChatGPT plays its silent clip, does not replace it either', async () => {
  const { app, deliver, replays } = await savedAndDownloading();
  await deliver();
  app.clock.now += 20;
  app.clickInMessage('a');
  app.clock.now += 20;
  await app.chatGPTPlays();
  assert.equal(replays(), 0);
  assert.equal(app.elements[0].dataset.requestId, 'ra-2');
});

test('RT-102: a real Read aloud click on a saved reply still replays it, in every order around a completing download', async () => {
  // click, download completes, ChatGPT plays twice (B's silent clip and A from memory, either first)
  let s = await savedAndDownloading();
  s.app.clickInMessage('a');
  await s.deliver();
  await s.app.chatGPTPlays();
  await s.app.chatGPTPlays();
  assert.equal(s.replays(), 1, 'click, then delivery');
  assert.equal(s.app.elements[0].dataset.requestId, 'ra-3');

  // download completes, click, then the two plays
  s = await savedAndDownloading();
  await s.deliver();
  s.app.clickInMessage('a');
  await s.app.chatGPTPlays();
  await s.app.chatGPTPlays();
  assert.equal(s.replays(), 1, 'delivery, then click');

  // download completes, ChatGPT plays its silent clip, then the click and its replay
  s = await savedAndDownloading();
  await s.deliver();
  await s.app.chatGPTPlays();
  s.app.clickInMessage('b'); // the reply that just finished downloading
  await s.app.chatGPTPlays();
  assert.equal(s.replays(), 1, 'a click right after the download completed');
  await s.app.chatGPTPlays();
  assert.equal(s.replays(), 1, 'once per click');
});

test('RT-102: a silent clip ChatGPT never played is not waited for beyond a second', async () => {
  const { app, deliver, replays } = await savedAndDownloading();
  await deliver(); // ChatGPT never plays this one
  app.clock.now += 1001;
  app.clickInMessage('a');
  await app.chatGPTPlays();
  assert.equal(replays(), 1, 'the replay is not mistaken for the old response');
});

test('RT-102: a response ChatGPT cancelled (a chat switch) is not expected to be played', async () => {
  const responses = [];
  const app = loadInterceptor(async (url, init) => responses.shift() ?? abortableResponse(init?.signal), { playsResponses: false });
  responses.push(audioResponse());
  await app.window.fetch(synthesizeUrl('a'));
  await app.chatGPTPlays();
  app.window.location.pathname = '/c/one';
  const caller = new AbortController();
  const chatGPT = app.window.fetch(synthesizeUrl('b'), { signal: caller.signal });
  await new Promise((r) => setTimeout(r, 8));
  app.window.location.pathname = '/c/two';
  caller.abort();
  await assert.rejects(chatGPT);
  await waitFor(() => types(app.messages).filter((type) => type === 'SYNTHESIZE_REQUEST_COMPLETED').length === 2);
  app.messages.length = 0;
  app.clickInMessage('a');
  await app.chatGPTPlays();
  assert.deepEqual(types(settled(app)), ['SYNTHESIZE_REQUEST_INTERCEPTED', 'SYNTHESIZE_REQUEST_COMPLETED'], 'replayed at once');
});

test('RT-102: video and live streams do not count as ChatGPT playing the silent clip', async () => {
  const { app, deliver, replays } = await savedAndDownloading();
  app.clickInMessage('a');
  await deliver();
  await app.chatGPTPlays({ tagName: 'VIDEO' }); // uses up the click, as before, but not the expected playback
  app.clickInMessage('a');
  await app.chatGPTPlays(); // B's silent clip
  assert.equal(replays(), 0);
  await app.chatGPTPlays(); // A from memory
  assert.equal(replays(), 1);
});

// ---- RT-108: a replay from memory that is not recognised ----

const UNRECOGNISED = /replayed a read-aloud from memory that was not recognised/;
const canaryLines = (app) => app.warnings.filter((w) => UNRECOGNISED.test(w));

// ChatGPT holds our silent clip for a reply we cannot match (no message id),
// and the player has closed
async function unmatchedSilentCopy(options) {
  const app = loadInterceptor(async () => audioResponse(), options);
  await app.window.fetch('/backend-api/synthesize?format=aac'); // no message id
  app.cancel('ra-1'); // the clip ended and the player closed
  app.messages.length = 0;
  app.clock.now += 5000; // some time later
  return app;
}

test('RT-108: ChatGPT replaying a silent copy we cannot match warns once and shows the reload message', async () => {
  const app = await unmatchedSilentCopy();
  app.clickInMessage('renamed'); // Read aloud, in a reply we hold nothing for
  await app.chatGPTPlays();
  assert.deepEqual(types(app.messages), ['REPLAY_UNAVAILABLE']);
  assert.equal(canaryLines(app).length, 1);
  // Again: the message again, the console line only once
  app.messages.length = 0;
  app.clickInMessage('renamed');
  await app.chatGPTPlays();
  assert.deepEqual(types(app.messages), ['REPLAY_UNAVAILABLE']);
  assert.equal(canaryLines(app).length, 1);
});

test('RT-108: a play() that comes too late for the click is reported too, once its length is known', async () => {
  const app = loadInterceptor(async () => audioResponse());
  await app.window.fetch(synthesizeUrl('m1'));
  app.cancel('ra-1');
  app.messages.length = 0;
  app.clock.now += 5000;
  app.clickInMessage('m1');
  app.clock.now += 1500; // a slow page: past the one-second window
  const media = app.chatGPTAudio({ duration: NaN }); // metadata not loaded yet
  await media.play();
  assert.equal(app.messages.length, 0, 'not before the clip is known to be ours');
  media.duration = SILENT_CLIP_SECONDS;
  media.dispatch('loadedmetadata');
  assert.deepEqual(types(app.messages), ['REPLAY_UNAVAILABLE']);
  assert.equal(canaryLines(app).length, 1);
});

test('RT-108: the normal silent playback after a download is never reported, however late', async () => {
  const app = loadInterceptor(async () => audioResponse(), { playsResponses: false });
  app.clickInMessage('m1');
  await app.window.fetch(synthesizeUrl('m1'));
  app.cancel('ra-1'); // closed before ChatGPT got round to its silent clip
  app.messages.length = 0;
  app.clock.now += 5000; // far past the window in which it is expected
  await app.chatGPTPlays();
  assert.equal(app.messages.length, 0);
  assert.equal(canaryLines(app).length, 0, 'no click since the response was handed over');

  // A click between the response and its playback (Copy, right as the download
  // completes) does not turn that expected playback into a report
  const other = loadInterceptor(async () => audioResponse(), { playsResponses: false });
  await other.window.fetch(synthesizeUrl('m1'));
  other.cancel('ra-1');
  other.messages.length = 0;
  other.clock.now += 20;
  other.clickInMessage('renamed');
  other.clock.now += 20;
  await other.chatGPTPlays();
  assert.equal(other.messages.length, 0);
  assert.equal(canaryLines(other).length, 0);
});

test('RT-108: never shown over a clip that is playing or loading (the console line only)', async () => {
  // playing
  let app = loadInterceptor(async () => audioResponse());
  await app.window.fetch('/backend-api/synthesize?format=aac');
  app.messages.length = 0;
  app.clock.now += 5000;
  app.clickInMessage('renamed');
  await app.chatGPTPlays();
  assert.equal(app.messages.length, 0);
  assert.equal(canaryLines(app).length, 1);
  assert.equal(app.elements.length, 1, 'the clip plays on');

  // loading (nothing playable yet)
  const slow = slowAudio();
  const responses = [audioResponse(), slow.response];
  app = loadInterceptor(async () => responses.shift());
  await app.window.fetch('/backend-api/synthesize?format=aac');
  app.cancel('ra-1');
  const loading = app.window.fetch(synthesizeUrl('m2'));
  await setImmediate();
  app.messages.length = 0;
  app.clock.now += 5000;
  app.clickInMessage('renamed');
  await app.chatGPTPlays();
  assert.equal(app.messages.length, 0);
  assert.equal(canaryLines(app).length, 1);
  slow.release();
  await loading;
});

test('RT-108: other audio on the page is never taken for a replay', async () => {
  const app = await unmatchedSilentCopy();
  const quiet = () => { assert.equal(app.messages.length, 0); assert.equal(canaryLines(app).length, 0); };
  app.clickInMessage('renamed');
  await app.chatGPTPlays({ duration: 0.5 }); // another length
  quiet();
  app.clickInMessage('renamed');
  await app.chatGPTPlays({ src: 'https://cdn.example/blip.mp3' }); // not a clip made from a response
  quiet();
  app.clickInMessage('renamed');
  await app.chatGPTPlays({ tagName: 'VIDEO' });
  quiet();
  app.clickInMessage('renamed');
  await app.chatGPTPlays({ srcObject: {} });
  quiet();
  app.clickInPlayer(); // our own Close or play button is not a ChatGPT control
  await app.chatGPTPlays();
  quiet();
  app.clickElsewhere();
  await app.chatGPTPlays();
  quiet();
  app.clickInMessage('renamed');
  app.clock.now += 10_001; // long after the click
  await app.chatGPTPlays();
  quiet();

  // (each of those is reported once its one difference is taken away)
  app.clickInMessage('renamed');
  await app.chatGPTPlays();
  assert.deepEqual(types(app.messages), ['REPLAY_UNAVAILABLE']);

  // Before any silent clip was handed out, nothing the page plays can be ours
  const fresh = loadInterceptor(async () => audioResponse());
  fresh.clock.now += 5000;
  fresh.clickInMessage('renamed');
  await fresh.chatGPTPlays();
  assert.equal(fresh.messages.length, 0);
  assert.equal(fresh.warnings.length, 0);
});

test('RT-108: the length the canary looks for is the length of the silent clip', () => {
  const source = readFileSync(new URL('../src/interceptor.ts', import.meta.url), 'utf8');
  const bytes = Buffer.from(source.match(/SILENT_AAC_BASE64 =\s*'([^']+)'/)[1], 'base64');
  let frames = 0;
  let sampleRate = 0;
  for (let at = 0; at + 7 <= bytes.length; frames++) {
    assert.equal(bytes[at], 0xff);
    sampleRate = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000][(bytes[at + 2] >> 2) & 15];
    at += ((bytes[at + 3] & 3) << 11) | (bytes[at + 4] << 3) | (bytes[at + 5] >> 5);
  }
  const seconds = (frames * 1024) / sampleRate;
  assert.ok(Math.abs(seconds - SILENT_CLIP_SECONDS) < 1e-9, `the test's own figure (${seconds})`);
  const declared = Number(source.match(/const SILENT_SECONDS = ([\d.]+)/)[1]);
  assert.ok(Math.abs(declared - seconds) < 0.001, `SILENT_SECONDS ${declared} vs ${seconds}`);
});

// ---- RT-107: a browser that refuses to start playback ----

test('RT-107: when the browser blocks autoplay, the clip is still delivered for the player to start', async () => {
  for (const mse of [undefined, fakeMediaSource()]) {
    const app = loadInterceptor(async () => realAudio(), { ...mse });
    app.autoplay.blocked = true;
    const response = await app.window.fetch(synthesizeUrl('m1'));
    await settle();
    assert.equal(response.status, 200, 'ChatGPT still gets its silent clip');
    assert.equal(app.elements.length, 1, 'the element stays, ready for the play button');
    assert.match(app.elements[0].src, /^blob:/);
    assert.ok(types(app.messages).includes('SYNTHESIZE_REQUEST_COMPLETED'));
    assert.ok(!types(app.messages).includes('SYNTHESIZE_REQUEST_FAILED'), 'a blocked start is not a failure');
    assert.equal(outcomeLines(app).length, 0);
    // A replay from memory is refused the same way, and is delivered the same way
    app.messages.length = 0;
    app.clickInMessage('m1');
    await app.chatGPTPlays().catch(() => {}); // ChatGPT's own play() is refused too
    await settle();
    assert.ok(types(app.messages).includes('SYNTHESIZE_REQUEST_COMPLETED'));
    assert.equal(app.elements.length, 1);
  }
});
// ---- PR 6: settings before the first sound, resume after a failure, our own exceptions ----

const PREFS_KEY = 'chatgpt-read-aloud-controls:prefs';
const savedPrefs = (prefs) => ({ [PREFS_KEY]: JSON.stringify(prefs) });

test('RT-115: the saved volume, mute and speed are on the element before it first plays (stream, whole clip, replay)', async () => {
  const storage = savedPrefs({ speed: 1.5, volume: 0.4, muted: true });
  const expected = { volume: 0.4, muted: true, playbackRate: 1.5, defaultPlaybackRate: 1.5 };
  const settings = ({ volume, muted, playbackRate, defaultPlaybackRate }) => ({ volume, muted, playbackRate, defaultPlaybackRate });

  // Streamed, and then replayed from memory
  const mse = fakeMediaSource();
  const app = loadInterceptor(async () => streamedResponse(adts(300, 200)), { ...mse, storage });
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  assert.deepEqual(app.playsWith.map(settings), [expected], 'the stream');
  app.clickInMessage('m1');
  await app.chatGPTPlays();
  await settle();
  assert.deepEqual(settings(app.playsWith.at(-1)), expected, 'the replay');

  // The whole clip, where it cannot be streamed
  const plain = loadInterceptor(async () => audioResponse(), { storage });
  await plain.window.fetch(synthesizeUrl('m1'));
  assert.deepEqual(plain.playsWith.map(settings), [expected], 'the whole clip');
});

test('RT-115: settings that are missing or not ours leave the element alone', async () => {
  for (const stored of [undefined, 'not json', 'null', JSON.stringify({ speed: 7, volume: 3, muted: 'yes' }), JSON.stringify({ speed: '2', volume: -1 })]) {
    const app = loadInterceptor(async () => audioResponse(), { storage: stored === undefined ? {} : { [PREFS_KEY]: stored } });
    await app.window.fetch(synthesizeUrl('m1'));
    assert.equal(app.playsWith.length, 1, String(stored));
    const { volume, muted, playbackRate, defaultPlaybackRate } = app.playsWith[0];
    assert.deepEqual([volume, muted, playbackRate, defaultPlaybackRate], [undefined, undefined, undefined, undefined], String(stored));
  }
});

// A reply whose first read-aloud broke off after it started playing, then
// further requests answered in turn. 1000 frames at 24 kHz are about 42.7 s.
async function resumeSetup(next, options = {}) {
  let app;
  const mse = fakeMediaSource({ playhead: () => app?.lastElement()?.currentTime ?? 0 });
  const responses = [() => brokenResponse(adts(300, 200), { before: () => streamingStarted(app)() }), ...next];
  app = loadInterceptor(async () => responses.shift()(), { ...mse, ...options });
  await assert.rejects(app.window.fetch(synthesizeUrl('m1')));
  await settle();
  app.cancel('ra-1'); // the player, once the buffered audio has played out
  return { app, mse };
}
const intercepted = (app) => app.messages.filter((m) => m.type === 'SYNTHESIZE_REQUEST_INTERCEPTED');
const longFrames = () => chunksOf(numberedFrames(1000), 100);

test('resume: the next request for the reply that failed starts at the place, and nothing plays from the beginning', async () => {
  const { app, mse } = await resumeSetup([() => streamedResponse(longFrames(), 0), () => streamedResponse(longFrames(), 0)]);
  app.post('RESUME_PLACE', { requestId: 'ra-1', time: 30 });
  app.playsWith.length = 0;
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();

  assert.equal(intercepted(app).at(-1).resumed, true, 'the player is told this one is resumed');
  const audio = app.elements[0];
  assert.equal(app.playsWith.length, 1, 'played once');
  assert.equal(app.playsWith[0].currentTime, 30, 'the playhead was at the place before playback was started');
  assert.equal(audio.currentTime, 30, 'and stays there: the clip is long enough');
  assert.equal(audio.dataset.resumed, 'true', 'marked for the player to say so');
  assert.ok(mse.sources.at(-1).ended, 'the clip completes as usual');
  assert.ok(mse.sources.at(-1).buffer.positions().includes(frameAt(30)), 'the audio at the place is buffered');
  assert.deepEqual(mse.sources.at(-1).buffer.misplaced(), [], 'every frame sits at its own time');

  // One request only: the clip completed, so a later request starts at 0:00
  app.cancel('ra-2');
  app.playsWith.length = 0;
  app.post('RESUME_PLACE', { requestId: 'ra-1', time: 30 }); // a stale id: ignored
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  assert.notEqual(intercepted(app).at(-1).resumed, true);
  assert.equal(app.playsWith[0].currentTime, 0);
  assert.equal(app.elements[0].dataset.resumed, undefined);
});

test('resume: a place further in than the SourceBuffer can hold is reached, at its exact time', async () => {
  // The buffer holds 6000 frames (256 s); the place is at 600 s
  let request = 0;
  const { app, mse } = await longClip({
    respond: (chunks, getApp) =>
      ++request === 1
        ? brokenResponse(adts(300, 200), { before: () => streamingStarted(getApp())() })
        : streamedResponse(chunks, 0),
  });
  await assert.rejects(app.window.fetch(synthesizeUrl('m1')));
  await settle();
  app.cancel('ra-1');
  app.post('RESUME_PLACE', { requestId: 'ra-1', time: 600 });
  app.playsWith.length = 0;
  await app.window.fetch(synthesizeUrl('m1'));
  for (let i = 0; i < 40; i++) await settle();

  const audio = app.elements[0];
  const { buffer } = mse.sources.at(-1);
  assert.deepEqual(app.playsWith.map((play) => play.currentTime), [600], 'nothing before the place was played');
  assert.equal(audio.currentTime, 600);
  assert.equal(audio.dataset.resumed, 'true');
  assert.ok(buffer.positions().includes(frameAt(600)), 'the audio at the place is buffered');
  assert.deepEqual(buffer.misplaced(), [], 'every frame sits at its own time');
  assert.deepEqual(app.warnings.filter((w) => /streaming playback failed/.test(w)), []);
});

test('resume: the playhead is allowed out to the place while it waits there, and only then', async () => {
  // Chrome keeps the playhead of an open stream inside what is buffered
  // unless the stream says it may go further (seen in headless Chrome: a
  // place at 2.9 s was pulled back to the 1.5 s buffered so far)
  const { app, mse } = await resumeSetup([() => streamedResponse(longFrames(), 0), () => streamedResponse(longFrames(), 0)]);
  app.post('RESUME_PLACE', { requestId: 'ra-1', time: 30 });
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  const source = mse.sources.at(-1);
  assert.deepEqual(source.liveRanges, [[0, 30]], 'out to the place, once');
  assert.equal(source.live, null, 'withdrawn once the audio reached the place');
  assert.equal(mse.sources[0].liveRanges, undefined, 'never for a clip that is not resumed');
});

test('resume: where the browser cannot hold the playhead at the place, the clip starts at 0:00 and does not claim to have resumed', async () => {
  const { app, mse } = await resumeSetup([() => streamedResponse(longFrames(), 0), () => streamedResponse(longFrames(), 0)]);
  delete mse.MediaSource.prototype.setLiveSeekableRange;
  app.post('RESUME_PLACE', { requestId: 'ra-1', time: 30 });
  app.playsWith.length = 0;
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  assert.equal(app.playsWith[0].currentTime, 0);
  assert.equal(app.elements[0].dataset.resumed, undefined);
  assert.ok(mse.sources.at(-1).ended, 'and plays as usual');
});

test('resume: without a place from the player, a request after a failure starts at 0:00', async () => {
  const { app } = await resumeSetup([() => streamedResponse(longFrames(), 0)]);
  app.playsWith.length = 0;
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  assert.notEqual(intercepted(app).at(-1).resumed, true);
  assert.equal(app.playsWith[0].currentTime, 0);
});

test('resume: a different reply, another chat, or the player taking the place back all start at 0:00', async () => {
  // A different reply: starts at 0:00, and the place is gone for good
  let { app } = await resumeSetup([() => streamedResponse(longFrames(), 0), () => streamedResponse(longFrames(), 0)]);
  app.post('RESUME_PLACE', { requestId: 'ra-1', time: 30 });
  app.playsWith.length = 0;
  await app.window.fetch(synthesizeUrl('m2'));
  await settle();
  assert.notEqual(intercepted(app).at(-1).resumed, true, 'another reply');
  assert.equal(app.playsWith[0].currentTime, 0);
  app.cancel('ra-2');
  app.playsWith.length = 0;
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  assert.notEqual(intercepted(app).at(-1).resumed, true, 'the first reply again: its place was dropped');
  assert.equal(app.playsWith[0].currentTime, 0);

  // Another chat by the time of the request
  ({ app } = await resumeSetup([() => streamedResponse(longFrames(), 0)]));
  app.post('RESUME_PLACE', { requestId: 'ra-1', time: 30 });
  app.window.location.pathname = '/c/two';
  app.playsWith.length = 0;
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  assert.notEqual(intercepted(app).at(-1).resumed, true, 'another chat');
  assert.equal(app.playsWith[0].currentTime, 0);

  // The player forgets it (Close, a chat change): a message without a time
  ({ app } = await resumeSetup([() => streamedResponse(longFrames(), 0)]));
  app.post('RESUME_PLACE', { requestId: 'ra-1', time: 30 });
  app.post('RESUME_PLACE', { requestId: 'ra-1' });
  app.playsWith.length = 0;
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  assert.notEqual(intercepted(app).at(-1).resumed, true, 'forgotten');
  assert.equal(app.playsWith[0].currentTime, 0);
});

test('resume: a place that is not a plain positive number of seconds, or names another request, is ignored', async () => {
  for (const place of [{ requestId: 'ra-1', time: '30' }, { requestId: 'ra-1', time: NaN }, { requestId: 'ra-1', time: Infinity }, { requestId: 'ra-1', time: -5 }, { requestId: 'ra-1', time: 0 }, { requestId: 'ra-9', time: 30 }, { time: 30 }]) {
    const { app } = await resumeSetup([() => streamedResponse(longFrames(), 0)]);
    app.post('RESUME_PLACE', place);
    app.playsWith.length = 0;
    await app.window.fetch(synthesizeUrl('m1'));
    await settle();
    assert.notEqual(intercepted(app).at(-1).resumed, true, JSON.stringify(place));
    assert.equal(app.playsWith[0].currentTime, 0, JSON.stringify(place));
  }
});

test('resume: a new clip shorter than the place plays from its start, and never ends by itself at once', async () => {
  // 1000 frames are 42.7 s: a place at 60 s is past the end of this clip
  const { app, mse } = await resumeSetup([() => streamedResponse(longFrames(), 0)]);
  app.post('RESUME_PLACE', { requestId: 'ra-1', time: 60 });
  let positionAtEnd = null;
  const endOfStream = mse.MediaSource.prototype.endOfStream;
  mse.MediaSource.prototype.endOfStream = function () {
    positionAtEnd = app.lastElement().currentTime;
    return endOfStream.call(this);
  };
  await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  const audio = app.elements[0];
  assert.ok(mse.sources.at(-1).ended);
  assert.equal(positionAtEnd, 0, 'the playhead went back to the start before the stream was ended (else the element ends at once)');
  assert.equal(audio.currentTime, 0);
  assert.equal(audio.dataset.resumed, undefined, 'no longer marked as resumed');
  assert.equal(types(app.messages).filter((t) => t !== 'PAUSES').at(-1), 'SYNTHESIZE_REQUEST_COMPLETED');
});

test('resume: a seek the user made while waiting is left alone when the clip completes', async () => {
  const { app, mse } = await resumeSetup([() => streamedResponse(longFrames(), 5)]);
  app.post('RESUME_PLACE', { requestId: 'ra-1', time: 40 });
  const done = app.window.fetch(synthesizeUrl('m1'));
  await waitFor(() => app.elements[0]?.currentTime === 40);
  const audio = app.elements[0];
  await waitFor(() => mse.sources.at(-1).buffer.frames >= 100);
  audio.currentTime = 2; // Home, a skip back: into audio that has arrived
  audio.dispatch('seeking');
  await done;
  await settle();
  assert.equal(audio.currentTime, 2, 'the user\u2019s seek wins');
  assert.ok(mse.sources.at(-1).ended);
});

test('resume: when the stream fails over to the full clip, that clip starts at the place too (or at its start if it is shorter)', async () => {
  for (const [duration, expected, resumed] of [[100, 30, 'true'], [10, 0, undefined]]) {
    let app;
    const failing = fakeMediaSource({ failAppend: true });
    const working = fakeMediaSource();
    const responses = [() => brokenResponse(adts(300, 200), { before: () => streamingStarted(app)() }), () => streamedResponse(adts(300, 200))];
    let use = working;
    class Switching { static isTypeSupported(type) { return type === 'audio/aac'; } constructor() { return new use.MediaSource(); } }
    app = loadInterceptor(async () => responses.shift()(), { MediaSource: Switching });
    await assert.rejects(app.window.fetch(synthesizeUrl('m1')));
    await settle();
    app.cancel('ra-1');
    app.post('RESUME_PLACE', { requestId: 'ra-1', time: 30 });
    use = failing;
    await app.window.fetch(synthesizeUrl('m1'));
    await settle();
    const audio = app.elements[0];
    assert.equal(audio.src, audio.dataset.downloadUrl, 'the full clip');
    audio.duration = duration;
    audio.dispatch('loadedmetadata');
    assert.equal(audio.currentTime, expected, `a ${duration} s clip`);
    assert.equal(audio.dataset.resumed, resumed);
  }
});

test('RT-119: an exception while setting up playback is not a failed download: ChatGPT gets its answer and the whole clip plays', async () => {
  class Throwing {
    static isTypeSupported(type) { return type === 'audio/aac'; }
    constructor() { throw new TypeError('MediaSource is broken'); }
  }
  const clip = join(...adts(300, 200, 250));
  const app = loadInterceptor(async () => streamedResponse([clip.slice(0, 350), clip.slice(350)]), { MediaSource: Throwing });
  const response = await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  assert.equal(response.status, 200, 'ChatGPT gets the silent clip, not a network error');
  assert.equal(response.headers.get('content-type'), 'audio/aac');
  assert.deepEqual(types(settled(app)), ['SYNTHESIZE_REQUEST_INTERCEPTED', 'SYNTHESIZE_REQUEST_COMPLETED'], 'no failure is reported');
  assert.equal(app.elements.length, 1);
  assert.equal(app.playsWith.length, 1, 'the clip plays');
  assert.equal((await app.blobs.at(-1).arrayBuffer()).byteLength, clip.length, 'from the full download');
  assert.deepEqual(outcomeLines(app), [], 'not counted as a failed read-aloud');
  assert.equal(app.warnings.filter((w) => /playback setup failed \(TypeError\)/.test(w)).length, 1, 'one line says what happened, by name only');
  assert.ok(!app.warnings.some((w) => /broken/.test(w)), 'the error\u2019s own text is not printed');

  // And the clip was kept: the next click replays it
  app.messages.length = 0;
  app.clickInMessage('m1');
  await app.chatGPTPlays();
  assert.equal(app.messages[0]?.type, 'SYNTHESIZE_REQUEST_INTERCEPTED');
});

test('RT-119/102: something of ours throwing after the download completed still answers ChatGPT, which is expected to play that answer', async () => {
  const app = loadInterceptor(async () => streamedResponse([join(...adts(300, 200, 250))]), { ...fakeMediaSource(), playsResponses: false });
  await app.window.fetch(synthesizeUrl('a'));
  await app.chatGPTPlays(); // ChatGPT plays A's silent clip
  // The very last step of B's download throws (here: telling the player)
  const post = app.window.postMessage;
  app.window.postMessage = (message, origin) => {
    if (message.type === 'SYNTHESIZE_REQUEST_COMPLETED') throw new Error('broken on purpose');
    return post(message, origin);
  };
  const response = await app.window.fetch(synthesizeUrl('b'));
  app.window.postMessage = post;
  await settle();
  assert.equal(response.status, 200, 'ChatGPT gets its answer, not a network error');
  assert.ok(!types(settled(app)).includes('SYNTHESIZE_REQUEST_FAILED'), 'and no failure is reported');
  assert.deepEqual(outcomeLines(app), []);
  assert.equal(app.elements[0].dataset.requestId, 'ra-2', 'B plays');
  app.messages.length = 0;
  app.clickInMessage('a'); // (Copy in A, say) just before ChatGPT plays B's silent clip
  await app.chatGPTPlays();
  assert.deepEqual(types(settled(app)), [], 'that playback is B\u2019s response, not a replay of A');
  assert.equal(app.elements[0].dataset.requestId, 'ra-2', 'B is still the clip');
});

test('RT-119: an exception in the stream partway through hands over to the full clip on the same element', async () => {
  const mse = fakeMediaSource();
  let appends = 0;
  const addSourceBuffer = mse.MediaSource.prototype.addSourceBuffer;
  mse.MediaSource.prototype.addSourceBuffer = function () {
    const buffer = addSourceBuffer.call(this);
    let updating = false;
    Object.defineProperty(buffer, 'updating', {
      get() { if (appends >= 2) throw new RangeError('the buffer went away'); return updating; },
      set(value) { updating = value; if (value) appends++; },
    });
    return buffer;
  };
  const frames = adts(300, 200, 250, 280);
  const app = loadInterceptor(async () => streamedResponse(frames, 5), mse);
  const response = await app.window.fetch(synthesizeUrl('m1'));
  await settle();
  assert.equal(response.status, 200);
  assert.ok(!types(app.messages).includes('SYNTHESIZE_REQUEST_FAILED'));
  assert.equal(types(settled(app)).at(-1), 'SYNTHESIZE_REQUEST_COMPLETED');
  const audio = app.elements[0];
  assert.equal(app.elements.length, 1, 'the same element, so the player stays attached');
  assert.equal(audio.src, audio.dataset.downloadUrl, 'now playing the full clip');
  assert.equal((await app.blobs.at(-1).arrayBuffer()).byteLength, join(...frames).length);
  assert.deepEqual(outcomeLines(app), []);
});

test('RT-119: a download that really breaks is still a failure for ChatGPT, even after an exception of our own', async () => {
  class Throwing {
    static isTypeSupported(type) { return type === 'audio/aac'; }
    constructor() { throw new TypeError('MediaSource is broken'); }
  }
  const error = new TypeError('network error');
  const app = loadInterceptor(async () => brokenResponse(adts(300, 200), { error }), { MediaSource: Throwing });
  await assert.rejects(app.window.fetch(synthesizeUrl('m1')), (caught) => caught === error);
  assert.equal(app.messages.at(-1).type, 'SYNTHESIZE_REQUEST_FAILED');
  assert.equal(outcomeLines(app).length, 1);
});

test('a failure tells the player its stage, status, cause, seconds and bytes, as codes and numbers only', async () => {
  const clock = { now: 1000 };
  // HTTP error
  let app = loadInterceptor(async () => new Response('secret words', { status: 503 }), { clock, version: '9.9.9' });
  await app.window.fetch(synthesizeUrl('m1'));
  assert.deepEqual({ ...app.messages.at(-1).details }, { stage: 'response', status: 503, cause: 'http', seconds: 0, bytes: 0 });
  // A download that breaks after 8.1 s and 500 bytes
  const mse = fakeMediaSource();
  app = loadInterceptor(async () => brokenResponse(adts(300, 200), { before: async () => { await streamingStarted(app)(); clock.now += 8100; } }), { ...mse, clock });
  await assert.rejects(app.window.fetch(synthesizeUrl('m1')));
  const failed = app.messages.at(-1);
  assert.deepEqual({ ...failed.details }, { stage: 'download', status: 200, cause: 'TypeError', seconds: 8.1, bytes: 500 });
  assert.match(outcomeLines(app)[0], /stage=download status=200 cause=TypeError after=8\.1s bytes=500$/, 'the same values as the console line');
  // The request itself failing: no status
  app = loadInterceptor(async () => { throw new TypeError('Failed to fetch https://chatgpt.com/secret'); }, { clock, online: false });
  await assert.rejects(app.window.fetch(synthesizeUrl('m1')));
  assert.deepEqual({ ...app.messages.at(-1).details }, { stage: 'request', cause: 'offline', seconds: 0, bytes: 0 });
  assert.ok(!JSON.stringify(app.messages.at(-1).details).includes('secret'));
});

test('RT-136: a clip closed while it was still loading is saved with its type, so its replay keeps exact times', async () => {
  const mse = fakeMediaSource();
  let answer;
  const app = loadInterceptor(() => new Promise((resolve) => (answer = resolve)), mse);
  const done = app.window.fetch(synthesizeUrl('m1'));
  await settle();
  app.cancel(app.messages[0].requestId); // closed before ChatGPT answered
  answer(streamedResponse(adts(300, 200, 250, 280, 260)));
  await done;
  await settle();
  const before = mse.sources.length;
  app.clickInMessage('m1');
  await app.chatGPTPlays();
  await settle();
  assert.equal(mse.sources.length, before + 1, 'the replay goes through MediaSource, not a plain Blob');
});
