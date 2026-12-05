import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const code = ts.transpileModule(readFileSync(new URL('../src/interceptor.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;

function loadInterceptor(fetch) {
  const messages = [];
  const elements = [];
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
    location: { origin: 'https://chatgpt.com' },
    postMessage: (message) => messages.push(message),
    addEventListener: (type, listener) => windowListeners.push(listener),
  };
  // Records the media title at the moment each element starts playing
  const mediaSession = { metadata: null };
  const titlesAtPlay = [];
  const document = {
    getElementById: (id) => elements.find((element) => element.id === id),
    createElement: () => {
      const element = {
        src: '', style: {}, dataset: {}, isConnected: false, paused: false,
        pause() { this.paused = true; },
        remove() { elements.splice(elements.indexOf(this), 1); this.isConnected = false; },
      };
      return element;
    },
    body: { appendChild: (element) => { elements.push(element); element.isConnected = true; } },
    addEventListener: (type, listener) => clickListeners.push(listener),
  };
  const clickListeners = [];
  // Stands in for HTMLMediaElement so the interceptor can patch play()
  class TestMediaElement {
    constructor() { this.id = ''; this.tagName = 'AUDIO'; this.srcObject = null; }
    play() { titlesAtPlay.push(mediaSession.metadata?.title ?? null); return Promise.resolve(); }
  }
  const clock = { now: 0 };
  vm.runInNewContext(code, {
    window, document, URL: TestURL, Response, Uint8Array, atob, exports: {},
    HTMLMediaElement: TestMediaElement, Date: { now: () => clock.now },
    navigator: { mediaSession },
    MediaMetadata: class { constructor(init) { this.title = init.title; } },
  });
  // A click on a toolbar button of a message. The id holder sits in a sibling
  // branch of a shared ancestor, as in ChatGPT's DOM.
  const clickInMessage = (messageId) => {
    const holder = { getAttribute: (name) => (name === 'data-chatgpt-selection-message-id' ? messageId : null) };
    const turn = { matches: () => false, querySelector: () => holder, parentElement: null };
    const bar = { matches: () => false, querySelector: () => null, parentElement: turn };
    const button = { matches: () => false, querySelector: () => null, parentElement: bar, closest: () => button };
    clickListeners.forEach((listener) => listener({ target: button }));
  };
  // A click on a menu item rendered outside any message (a portalled menu)
  const clickMenuItem = () => {
    const item = { matches: (sel) => sel.includes('menuitem'), querySelector: () => null, parentElement: null };
    item.closest = () => item;
    clickListeners.forEach((listener) => listener({ target: item }));
  };
  // A click on something that is neither a button nor a menu item
  const clickElsewhere = () => clickListeners.forEach((listener) => listener({ target: { closest: () => null } }));
  // ChatGPT starting its own playback (a replay from memory needs no request)
  const chatGPTPlays = (props = {}) =>
    TestMediaElement.prototype.play.call(Object.assign(new TestMediaElement(), props));
  // The content script closing the player while a request is loading
  const cancel = (requestId) =>
    windowListeners.forEach((listener) =>
      listener({ source: window, data: { source: 'chatgpt-read-aloud-controls', type: 'CANCEL_PLAYBACK', requestId } }));
  return { window, messages, blobs, elements, clickInMessage, clickMenuItem, clickElsewhere, chatGPTPlays, clock, cancel, titlesAtPlay };
}

const audioResponse = () => new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'audio/aac' } });
const synthesizeUrl = (messageId) => `/backend-api/synthesize?message_id=${messageId}&format=aac`;
const types = (messages) => messages.map((message) => message.type);

test('finishes downloading audio before the caller can finish playback and abort its request', async () => {
  const abort = new AbortController();
  let stream;
  const body = new ReadableStream({
    start(controller) {
      stream = controller;
      abort.signal.addEventListener('abort', () => controller.error(abort.signal.reason));
      controller.enqueue(new Uint8Array([1, 2]));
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
    stream.enqueue(new Uint8Array([3, 4]));
    stream.close();
  }
  await result;
  await setImmediate();
  assert.equal(returnedEarly, false, 'silent playback finished while the real download was still pending');
  assert.deepEqual([...new Uint8Array(await app.blobs[0].arrayBuffer())], [1, 2, 3, 4]);
  assert.equal(app.messages.at(-1).type, 'SYNTHESIZE_REQUEST_COMPLETED');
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
  assert.deepEqual(types(app.messages), ['SYNTHESIZE_REQUEST_INTERCEPTED', 'SYNTHESIZE_REQUEST_COMPLETED']);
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

  assert.deepEqual(types(app.messages), ['SYNTHESIZE_REQUEST_INTERCEPTED', 'SYNTHESIZE_REQUEST_COMPLETED']);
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
  assert.equal(app.messages.length, 2); // one INTERCEPTED + COMPLETED pair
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
      controller.enqueue(new Uint8Array([1]));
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
  assert.equal(app.messages.length, 2); // m1 was still saved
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
  assert.equal(app.messages.at(-1).type, 'SYNTHESIZE_REQUEST_COMPLETED');
  app.messages.length = 0;
  app.clickInMessage('m1');
  await app.chatGPTPlays();
  assert.equal(app.messages.length, 2); // replayable later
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
  assert.equal(app.messages.length, 2);
});

test('evicts the least recently used clips past 48 MB, and says so on replay', async () => {
  const MB = 1024 * 1024;
  const big = () => new Response(new Uint8Array(20 * MB), { headers: { 'content-type': 'audio/aac' } });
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
  assert.equal(app.messages.length, 2);
});

test('replays when Read aloud is an item in a menu opened from the message', async () => {
  const app = loadInterceptor(async () => audioResponse());
  await app.window.fetch(synthesizeUrl('m1'));
  app.messages.length = 0;

  app.clickInMessage('m1'); // "More actions"
  app.clickMenuItem(); // "Read aloud", rendered outside the message
  await app.chatGPTPlays();

  assert.deepEqual(types(app.messages), ['SYNTHESIZE_REQUEST_INTERCEPTED', 'SYNTHESIZE_REQUEST_COMPLETED']);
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
