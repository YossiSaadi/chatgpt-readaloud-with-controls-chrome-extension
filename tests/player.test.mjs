// Tests for the content script (src/index.ts): the player, its loading flow,
// shortcut commands, media keys and the speed menu. The real script runs in a
// jsdom page; audio playback, chrome.* and Media Session are faked.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import ts from 'typescript';

const code = ts.transpileModule(readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;

const SOURCE = 'chatgpt-read-aloud-controls';
const AUDIO_ID = 'chatgpt-read-aloud-controls-audio';
// A clock the test drives, for tests that wait across the player's timers
// (RT-107): the page's timers, animation frames and Date run on it, so "1.2 s
// later" means exactly that however busy the machine is, and "nothing
// happened" is checked after the timers really ran. advance() runs every due
// timer in order, letting promises, observers and jsdom's own tasks run in
// between. One clock can drive several pages (two tabs).
function virtualClock() {
  let now = Date.UTC(2026, 0, 1);
  let ids = 0;
  const timers = new Map();
  const add = (fn, ms, every, args) => {
    const id = ++ids;
    timers.set(id, { id, at: now + Math.max(0, Number(ms) || 0), every, fn, args });
    return id;
  };
  const install = (window) => {
    const RealDate = window.Date;
    window.Date = class extends RealDate {
      constructor(...args) { if (args.length) super(...args); else super(now); }
      static now() { return now; }
    };
    window.setTimeout = (fn, ms, ...args) => add(fn, ms, 0, args);
    window.setInterval = (fn, ms, ...args) => add(fn, ms, Math.max(1, Number(ms) || 0), args);
    window.clearTimeout = window.clearInterval = (id) => { timers.delete(id); };
    window.requestAnimationFrame = (fn) => add(() => fn(now), 16, 0, []);
    window.cancelAnimationFrame = (id) => { timers.delete(id); };
  };
  const breathe = () => new Promise((resolve) => setTimeout(resolve, 0));
  const advance = async (ms = 0) => {
    const target = now + ms;
    for (;;) {
      await breathe();
      let next = null;
      for (const timer of timers.values()) {
        if (timer.at <= target && (!next || timer.at < next.at || (timer.at === next.at && timer.id < next.id))) next = timer;
      }
      if (!next) break;
      now = Math.max(now, next.at);
      if (next.every) next.at = now + next.every;
      else timers.delete(next.id);
      next.fn(...next.args);
    }
    now = target;
  };
  return { install, advance, now: () => now };
}
// The clock of the page under test, when it has one (see loadTimed)
let activeClock = null;
// Wait: on the page's own clock when the test drives one, otherwise for real
const tick = (ms = 0) => (activeClock ? activeClock.advance(ms) : new Promise((resolve) => setTimeout(resolve, ms)));
// Must match ADVANCE_TIMEOUT_MS in src/index.ts
const ADVANCE_TIMEOUT = 4000;

async function loadPlayer({
  getMessage = () => '',
  geometry,
  runtimeId = 'test',
  uiLanguage = 'en',
  url = 'https://chatgpt.com/c/test',
  storage = {},
  html = '<!DOCTYPE html><body><textarea id="composer"></textarea></body>',
  locks,
  // What the service worker answers: the assigned keys (null = unknown), and
  // whether it could open the browser's shortcut settings
  shortcuts = { rewind: 'Alt+Shift+J', 'play-pause': '', forward: 'Alt+Shift+L' },
  openSettings = true,
  clock,
  BroadcastChannel,
  // The extension's version, as its manifest gives it (absent: the console
  // lines and the copied details simply leave it out)
  version,
} = {}) {
  const dom = new JSDOM(html, {
    url,
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  if (clock) {
    clock.install(window);
    activeClock = clock;
  }
  if (BroadcastChannel) window.BroadcastChannel = BroadcastChannel;
  // Capture the local diagnostic warnings the script prints (nothing leaves)
  const warnings = [];
  window.console.warn = (...args) => warnings.push(args.join(' '));
  const posted = [];
  let onCommand;
  // What the player asked the service worker, and a switch for "the extension
  // was updated under this page": the old script's chrome.* calls then throw
  const asked = [];
  const worker = { shortcuts, openSettings, alive: true };
  const gone = () => {
    throw new Error('Extension context invalidated.');
  };
  window.chrome = {
    runtime: {
      get id() {
        return worker.alive ? runtimeId : undefined;
      },
      onMessage: { addListener: (listener) => (onCommand = listener) },
      ...(version ? { getManifest: () => (worker.alive ? { version } : gone()) } : {}),
      sendMessage: (message) => {
        if (!worker.alive) gone();
        asked.push(message);
        const answer = message?.type === 'open-shortcut-settings' ? worker.openSettings : worker.shortcuts;
        return Promise.resolve(typeof answer === 'function' ? answer() : answer);
      },
    },
    i18n: { getMessage: (...args) => (worker.alive ? getMessage(...args) : gone()), getUILanguage: () => uiLanguage },
  };
  const mediaSession = { metadata: null, handlers: {}, setActionHandler(action, handler) { this.handlers[action] = handler; } };
  Object.defineProperty(window.navigator, 'mediaSession', { value: mediaSession });
  window.MediaMetadata = class { constructor(init) { Object.assign(this, init); } };
  // jsdom has no media playback: play/pause just flip a flag. play() can
  // refuse, as a browser does when autoplay is blocked (RT-107): set
  // autoplay.blocked.
  const autoplay = { blocked: false };
  const media = window.HTMLMediaElement.prototype;
  Object.defineProperty(media, 'paused', { configurable: true, get() { return this._paused ?? true; } });
  media.play = function () {
    if (autoplay.blocked) {
      return Promise.reject(new window.DOMException("play() failed because the user didn't interact with the document first.", 'NotAllowedError'));
    }
    this._paused = false;
    return Promise.resolve();
  };
  media.pause = function () { this._paused = true; };
  // jsdom has no blob URLs
  window.URL.createObjectURL = () => 'blob:https://chatgpt.com/test';
  window.URL.revokeObjectURL = () => {};
  // Record what the player posts to the interceptor
  const postMessage = window.postMessage.bind(window);
  window.postMessage = (data, origin) => { posted.push(data); postMessage(data, origin); };
  if (geometry) window.localStorage.setItem('chatgpt-read-aloud-controls:geometry', geometry);
  for (const [k, v] of Object.entries(storage)) window.localStorage.setItem(k, v);
  if (locks) Object.defineProperty(window.navigator, 'locks', { value: locks, configurable: true });
  window.eval(code);
  // The page is still loading here; the script starts on DOMContentLoaded
  while (!window.document.getElementById('custom-chatgpt-audio-player')) await tick(1);

  const $ = (selector) => window.document.querySelector(selector);
  const player = () => window.document.getElementById('custom-chatgpt-audio-player');
  const send = async (type, requestId, extra = {}) => {
    window.dispatchEvent(new window.MessageEvent('message', { data: { source: SOURCE, type, requestId, ...extra }, source: window }));
    await tick();
  };
  // The interceptor's part: an element stamped with the request, playing a blob
  const addAudio = (requestId, { duration = 30, src = 'blob:https://chatgpt.com/clip' } = {}) => {
    window.document.getElementById(AUDIO_ID)?.remove();
    const audio = window.document.createElement('audio');
    audio.id = AUDIO_ID;
    audio.dataset.requestId = requestId;
    Object.defineProperty(audio, 'src', { configurable: true, get: () => src, set() {} });
    Object.defineProperty(audio, 'duration', { configurable: true, get: () => duration });
    window.document.body.appendChild(audio);
    audio.play().catch(() => {}); // as the interceptor does: a blocked start is left to the play button
    return audio;
  };
  // Loads a clip the way the interceptor does: started, element, completed
  // fromClick: the interceptor saw the request is for the message just clicked
  const loadClip = async (requestId = 'ra-1', options, { fromClick = true } = {}) => {
    await send('SYNTHESIZE_REQUEST_INTERCEPTED', requestId, { fromClick });
    const audio = addAudio(requestId, options);
    await send('SYNTHESIZE_REQUEST_COMPLETED', requestId);
    return audio;
  };
  // Sends a shortcut command; resolves with the reply, or 'no reply'
  const command = (name, extra = {}) =>
    new Promise((resolve) => {
      const async = onCommand({ command: name, ...extra }, {}, resolve);
      if (async !== true) setTimeout(() => resolve('no reply'), 0);
    });
  const key = (element, key) =>
    element.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  const shown = (selector) => {
    const element = $(selector);
    return !!element && element.style.display !== 'none';
  };
  const close = () => {
    if (clock && activeClock === clock) activeClock = null;
    window.close();
  };
  return { window, $, player, send, addAudio, loadClip, command, key, shown, posted, warnings, mediaSession, asked, worker, autoplay, close };
}

// The player on a clock the test drives: every tick() in the test (and in the
// helpers it calls) then advances that clock instead of waiting.
const loadTimed = (options = {}) => loadPlayer({ ...options, clock: options.clock ?? virtualClock() });

test('loading: shows the player disabled with a spinner, then enables it on completion', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-1');
  assert.ok(app.player().classList.contains('disabled'));
  assert.ok(app.shown('.loading-spinner'));

  app.addAudio('ra-1');
  await app.send('SYNTHESIZE_REQUEST_COMPLETED', 'ra-1');
  assert.ok(!app.player().classList.contains('disabled'));
  assert.ok(!app.shown('.loading-spinner'), 'spinner hides once the duration is known');
  assert.ok(app.shown('.loading-indicator'), 'the tip line stays');
  assert.equal(app.$('.total-time').textContent, '0:30');
});

test('loading: an element from another request is never bound; the error shows and shortcuts are released', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-2');
  app.addAudio('ra-1'); // stale element from an older click
  await app.send('SYNTHESIZE_REQUEST_COMPLETED', 'ra-2');
  assert.ok(app.shown('.error-message'));
  assert.equal(await app.command('play-pause'), 'no reply');
});

test('loading: an element without a blob src is never bound', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-1');
  app.addAudio('ra-1', { src: 'https://example.com/other.mp3' });
  await app.send('SYNTHESIZE_REQUEST_COMPLETED', 'ra-1');
  assert.ok(app.shown('.error-message'));
});

test('loading: an aborted request closes the player quietly', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-1');
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-1', { aborted: true });
  assert.ok(app.player().classList.contains('hidden'));
  assert.ok(!app.shown('.error-message'));
});

test('closing while loading tells the interceptor to cancel that request', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-7');
  app.$('.close-button').click();
  assert.deepEqual(
    app.posted.filter((m) => m.type === 'CANCEL_PLAYBACK').map((m) => m.requestId),
    ['ra-7'],
  );
});

test('shortcuts: act on the clip and claim the command; no clip means no reply', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  assert.equal(await app.command('rewind'), 'no reply');

  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-1');
  assert.equal(await app.command('rewind'), true, 'a loading clip claims the command');

  const audio = app.addAudio('ra-1');
  await app.send('SYNTHESIZE_REQUEST_COMPLETED', 'ra-1');
  audio.currentTime = 15;
  assert.equal(await app.command('rewind'), true);
  assert.equal(audio.currentTime, 5);
  assert.equal(await app.command('forward'), true);
  assert.equal(audio.currentTime, 15);
  assert.equal(audio.paused, false);
  assert.equal(await app.command('play-pause'), true);
  assert.equal(audio.paused, true, 'toggle reads the element, not polled state');
  assert.equal(await app.command('play-pause'), true);
  assert.equal(audio.paused, false);
});

test('forward does nothing while the duration is unknown', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const audio = await app.loadClip('ra-1', { duration: Infinity });
  audio.currentTime = 3;
  await app.command('forward');
  assert.equal(audio.currentTime, 3);
});

test('media keys: neutral title, ±10s handlers, and only our own metadata is cleared', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const audio = await app.loadClip();
  assert.equal(app.mediaSession.metadata.title, 'ChatGPT Read Aloud');
  audio.currentTime = 20;
  app.mediaSession.handlers.previoustrack();
  assert.equal(audio.currentTime, 10);
  app.mediaSession.handlers.nexttrack();
  assert.equal(audio.currentTime, 20);

  app.$('.close-button').click();
  assert.equal(app.mediaSession.metadata, null);
  assert.equal(app.mediaSession.handlers.nexttrack, null);

  // Someone else's metadata is left alone
  const theirs = new app.window.MediaMetadata({ title: 'Something else' });
  app.mediaSession.metadata = theirs;
  app.mediaSession.handlers.nexttrack = 'theirs';
  await app.loadClip('ra-2');
  app.mediaSession.metadata = theirs;
  app.$('.close-button').click();
  assert.equal(app.mediaSession.metadata, theirs);
});

test('tips: show the assigned keys as keycaps and skip unassigned ones', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  await app.loadClip();
  await tick(10);
  const keys = [...app.$('.tip').querySelectorAll('kbd')].map((kbd) => kbd.textContent);
  assert.ok(keys.length > 0, 'a tip is rendered');
  assert.ok(
    [['Alt', 'Shift', 'J'], ['Alt', 'Shift', 'L'], ['⏮︎', '⏯︎', '⏭︎'], ['Alt']].some(
      (expected) => JSON.stringify(expected) === JSON.stringify(keys),
    ),
    `unexpected keys ${keys}`,
  );
});

test('speed menu: keyboard opens, moves, picks and closes', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const audio = await app.loadClip();
  const button = app.$('.speed-button');
  button.focus();
  app.key(button, 'ArrowDown');
  assert.equal(button.getAttribute('aria-expanded'), 'true');
  assert.equal(app.window.document.activeElement.dataset.speed, '1');
  app.key(app.window.document.activeElement, 'ArrowDown');
  app.key(app.window.document.activeElement, 'Enter');
  assert.equal(audio.playbackRate, 1.25);
  assert.equal(button.getAttribute('aria-expanded'), 'false');
  assert.equal(app.window.document.activeElement, button);

  app.key(button, 'ArrowDown');
  app.key(app.window.document.activeElement, 'Escape');
  assert.equal(button.getAttribute('aria-expanded'), 'false');
});

test('progress slider: keys seek and the slider reports the time', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const audio = await app.loadClip('ra-1', { duration: 60 });
  audio.currentTime = 0;
  const slider = app.$('.progress-bar');
  app.key(slider, 'ArrowRight');
  app.key(slider, 'PageUp');
  assert.equal(audio.currentTime, 15);
  assert.equal(slider.getAttribute('aria-valuetext'), '0:15 of 1:00');
  app.key(slider, 'End');
  assert.equal(audio.currentTime, 60);
  app.key(slider, 'Home');
  assert.equal(audio.currentTime, 0);
});

test('opening the player never takes focus from the message box', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  // ChatGPT's message box is contenteditable, not a textarea
  const composer = app.window.document.createElement('div');
  composer.setAttribute('contenteditable', 'true');
  composer.tabIndex = 0;
  app.window.document.body.prepend(composer);
  composer.focus();
  await app.loadClip();
  await tick(150); // focus is moved after a short delay
  assert.equal(app.window.document.activeElement, composer);
});

test('every player label is translated, and translations are escaped', async (t) => {
  // Every message comes back as «key» with markup-breaking characters
  const app = await loadPlayer({ getMessage: (key) => `«${key}» "<b>&'` });
  t.after(app.close);
  await app.loadClip();
  const player = app.player();
  assert.equal(player.querySelectorAll('b').length, 0, 'translations are inserted as text');
  const labels = [...player.querySelectorAll('[aria-label], [title]')].flatMap((el) =>
    ['aria-label', 'title'].map((name) => el.getAttribute(name)).filter(Boolean),
  );
  const texts = [...player.querySelectorAll('.continuous-label, .sr-only, .tip span:last-child')]
    .map((el) => el.textContent)
    .filter(Boolean);
  const english = [...labels, ...texts].filter((text) => !text.includes('«'));
  assert.deepEqual(english, [], 'untranslated strings');
});

test('every string key the player uses exists in all 52 locales', () => {
  const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  const used = new Set([...source.matchAll(/\bt\('(\w+)'/g)].map((match) => match[1]));
  // Keys passed through data rather than a literal t('...') call
  for (const match of source.matchAll(/key: '(\w+)'/g)) used.add(match[1]);
  assert.ok(used.size > 25, `found only ${used.size} keys`);
  const root = new URL('../_locales/', import.meta.url);
  const locales = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  assert.equal(locales.length, 52);
  for (const { name } of locales) {
    const messages = JSON.parse(readFileSync(new URL(`${name}/messages.json`, root), 'utf8'));
    const missing = [...used].filter((key) => !messages[key]?.message);
    assert.deepEqual(missing, [], `${name} is missing keys`);
  }
});

test('the generated Follow coach copy actually mentions scrolling (not overwritten by a stale dict)', () => {
  // Reads the real generated catalogue, so the jsdom empty-string getMessage
  // stub can't hide a coach string that never ships (RT round-3 item 1).
  const en = JSON.parse(
    readFileSync(new URL('../_locales/en/messages.json', import.meta.url), 'utf8'),
  );
  assert.match(en.pFollowCoach.message, /scroll/i, 'the coach mentions the page scrolling/following');
  assert.ok(en.pFollowPaused.message, 'the "Following paused" live-region string ships');
});

test('speed and volume are remembered for the next clip', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  await app.loadClip('ra-1');
  app.$('.speed-option[data-speed="3"]').click();
  const volume = app.$('.volume-input');
  volume.value = '40';
  volume.dispatchEvent(new app.window.Event('input', { bubbles: true }));

  const next = await app.loadClip('ra-2');
  assert.equal(next.playbackRate, 3);
  assert.equal(next.volume, 0.4);
  assert.equal(app.$('.speed-text').textContent, '3x');
  assert.equal(app.$('.volume-input').value, '40');
});

test('mute is remembered, and moving the volume slider unmutes', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  await app.loadClip('ra-1');
  app.$('.volume-button').click();
  const next = await app.loadClip('ra-2');
  assert.equal(next.muted, true);
  const volume = app.$('.volume-input');
  volume.value = '70';
  volume.dispatchEvent(new app.window.Event('input', { bubbles: true }));
  assert.equal(next.muted, false);
  assert.equal((await app.loadClip('ra-3')).muted, false);
});

test('corrupt or out-of-range saved settings fall back to defaults', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  app.window.localStorage.setItem('chatgpt-read-aloud-controls:prefs', '{"speed":7,"volume":5,"muted":"yes"}');
  const audio = await app.loadClip();
  assert.equal(audio.playbackRate, 1);
  assert.equal(audio.volume, 1);
  assert.equal(audio.muted, false);
  app.window.localStorage.setItem('chatgpt-read-aloud-controls:prefs', 'not json');
  assert.equal((await app.loadClip('ra-2')).playbackRate, 1);
});

test('a replay of a dropped clip shows the reload hint', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  await app.send('REPLAY_UNAVAILABLE', 'ra-9');
  assert.ok(app.player().classList.contains('visible'));
  assert.ok(app.shown('.error-message'));
  assert.match(app.$('.error-text').textContent, /Reload the page/);
});

// Two replies, each with ChatGPT's own Read aloud button (label in the page's
// language; the player never hard-codes it)
function addReplies(app, label = 'הקראה בקול') {
  const doc = app.window.document;
  const buttons = [1, 2, 3].map((n) => {
    const turn = doc.createElement('div');
    const copy = doc.createElement('button');
    copy.setAttribute('aria-label', 'Copy');
    const read = doc.createElement('button');
    read.setAttribute('aria-label', label);
    read.dataset.reply = String(n);
    turn.append(copy, read);
    doc.body.insertBefore(turn, app.player());
    return read;
  });
  const clicked = [];
  for (const button of buttons) button.addEventListener('click', () => clicked.push(button.dataset.reply));
  return { buttons, clicked };
}

const end = async (app, audio) => {
  Object.defineProperty(audio, 'ended', { configurable: true, get: () => true });
  audio.dispatchEvent(new app.window.Event('ended'));
  await tick();
};

test('continuous listening: when on, the next reply starts after a clip ends', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { buttons, clicked } = addReplies(app);
  app.$('.continuous-button').click();
  assert.equal(app.$('.continuous-button').getAttribute('aria-pressed'), 'true');

  buttons[0].click(); // the user starts reply 1
  const audio = await app.loadClip('ra-1');
  await end(app, audio);
  assert.deepEqual(clicked, ['1', '2']);

  // reply 2 plays, then 3, then there is nothing after it
  await end(app, await app.loadClip('ra-2'));
  assert.deepEqual(clicked, ['1', '2', '3']);
  await end(app, await app.loadClip('ra-3'));
  assert.deepEqual(clicked, ['1', '2', '3']);
});

test('continuous listening is off by default and remembered when turned on', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { buttons, clicked } = addReplies(app);
  buttons[0].click();
  await end(app, await app.loadClip('ra-1'));
  assert.deepEqual(clicked, ['1'], 'off: nothing else starts');

  app.$('.continuous-button').click();
  assert.equal(JSON.parse(app.window.localStorage.getItem('chatgpt-read-aloud-controls:prefs')).continuous, true);
});

test('continuous listening ignores clips not started from a page button', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { clicked } = addReplies(app);
  app.$('.continuous-button').click();
  // e.g. started long after the last click: no source to continue from
  await end(app, await app.loadClip('ra-1'));
  assert.deepEqual(clicked, []);
});

test('the player closes about a second after a clip ends, and stops claiming shortcuts', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const audio = await app.loadClip();
  assert.equal(await app.command('rewind'), true);
  await end(app, audio);
  await tick(1100);
  assert.ok(app.player().classList.contains('hidden'));
  assert.equal(await app.command('rewind'), 'no reply');
});

test('continuous listening with no next reply closes the player too', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { buttons } = addReplies(app);
  app.$('.continuous-button').click();
  buttons[2].click(); // the last reply: nothing after it
  await end(app, await app.loadClip());
  await tick(1100);
  assert.ok(app.player().classList.contains('hidden'));
});

test('a keyboard change while no clip is bound never overwrites saved settings', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const audio = await app.loadClip('ra-1');
  app.$('.speed-option[data-speed="2"]').click();
  audio.volume = 0.4;
  const volume = app.$('.volume-input');
  volume.value = '40';
  volume.dispatchEvent(new app.window.Event('input', { bubbles: true }));
  app.$('.close-button').click(); // no clip now; state is reset to defaults

  volume.value = '100';
  volume.dispatchEvent(new app.window.Event('input', { bubbles: true }));
  app.$('.continuous-button').click(); // toggling saves only its own field
  const saved = JSON.parse(app.window.localStorage.getItem('chatgpt-read-aloud-controls:prefs'));
  assert.deepEqual(saved, { speed: 2, volume: 0.4, muted: false, continuous: true, followAlong: true, skip: 10 });
});

test('continuous listening follows a change made in another tab', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { buttons, clicked } = addReplies(app);
  app.$('.continuous-button').click();
  buttons[0].click();
  const audio = await app.loadClip('ra-1');
  // another tab turns it off while this clip plays
  app.window.localStorage.setItem('chatgpt-read-aloud-controls:prefs', JSON.stringify({ continuous: false }));
  await end(app, audio);
  assert.deepEqual(clicked, ['1']);
});

// ---- Autoplay: read a brand-new reply once ChatGPT finishes generating ----

// Shared localStorage for a tab that loads with Autoplay already on and a
// remembered Read aloud label.
const PREFS_ON = {
  'chatgpt-read-aloud-controls:prefs': JSON.stringify({ speed: 1, volume: 1, muted: false, continuous: true, followAlong: true }),
  'chatgpt-read-aloud-controls:readaloud': JSON.stringify({ label: 'Read aloud' }),
};

// A reply turn carrying a message id and ChatGPT's own Read aloud button (the
// label is in the page's language; the player never hard-codes it). With
// menu:true, Read aloud lives under a "More actions" button that opens a menu
// (a body-level portal, outside the message, closing on Escape or on choosing
// an item) — the path the extension also supports. With withButton:false the
// toolbar starts empty, so a test can add the Read aloud button later (the
// action bar appearing when generation ends). Clicks are recorded as read:<id>
// (and more:<id> for the menu trigger).
function addReplyWithId(app, id, { label = 'Read aloud', menu = false, moreLabel = 'More actions', clicks = [], withButton = true, idAttr = 'data-message-id' } = {}) {
  const doc = app.window.document;
  const turn = doc.createElement('div');
  turn.setAttribute(idAttr, id); // the id holder is an ancestor of the toolbar
  const toolbar = doc.createElement('div');
  const copy = doc.createElement('button');
  copy.setAttribute('aria-label', 'Copy'); // a decoy toolbar button
  toolbar.append(copy);
  const trigger = doc.createElement('button');
  if (menu) {
    trigger.setAttribute('aria-label', moreLabel);
    trigger.addEventListener('click', () => {
      clicks.push('more:' + id);
      const panel = doc.createElement('div');
      panel.setAttribute('role', 'menu');
      const item = doc.createElement('div');
      item.setAttribute('role', 'menuitem');
      item.setAttribute('aria-label', label);
      item.addEventListener('click', () => {
        clicks.push('read:' + id);
        panel.remove(); // a menu closes once an item is chosen
      });
      panel.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') panel.remove(); // ...or on Escape
      });
      panel.append(item);
      doc.body.append(panel);
    });
  } else {
    trigger.setAttribute('aria-label', label);
    trigger.addEventListener('click', () => clicks.push('read:' + id));
  }
  if (withButton) toolbar.append(trigger);
  turn.append(toolbar);
  doc.body.insertBefore(turn, app.player());
  return { turn, trigger, toolbar, clicks };
}

// ChatGPT's Stop control while it generates (the stable, data-testid layout).
function addStop(app, label = 'Stop streaming') {
  const stop = app.window.document.createElement('button');
  stop.setAttribute('data-testid', 'stop-button');
  stop.setAttribute('aria-label', label);
  app.window.document.body.append(stop);
  return stop;
}

// ChatGPT's 2026-12 composer, as seen live on chatgpt.com: a <form> holding a
// ProseMirror contenteditable (role="textbox", aria-label "Ask ChatGPT") — NO
// #prompt-textarea — plus the idle action buttons. None of the idle buttons is
// a Stop or carries a square glyph, so the detector stays quiet at idle. The
// form is created once and reused (returned on later calls).
function composerForm(app) {
  const doc = app.window.document;
  let form = doc.querySelector('form.ra-test-composer');
  if (form) return form;
  form = doc.createElement('form');
  form.className = 'ra-test-composer';
  const box = doc.createElement('div');
  box.setAttribute('role', 'textbox');
  box.setAttribute('aria-label', 'Ask ChatGPT');
  box.className = 'ProseMirror';
  box.setAttribute('contenteditable', 'true');
  form.append(box);
  // Idle composer buttons (each an arrow/path icon, never a square <rect>).
  for (const label of ['Add files and more', 'Select ChatGPT model', 'Dictate', 'Start Voice']) {
    const b = doc.createElement('button');
    b.setAttribute('aria-label', label);
    b.innerHTML = '<svg viewBox="0 0 24 24"><path d="M4 4h16"></path></svg>';
    form.append(b);
  }
  doc.body.append(form);
  return form;
}

// During generation the Stop control is a plain button (aria-label just "Stop",
// no data-testid) that is the composer's primary action button. `icon` adds the
// square stop glyph so the language-robust path (non-English label) can be
// exercised.
function addComposerStop(app, { label = 'Stop', icon = false } = {}) {
  const form = composerForm(app);
  const stop = app.window.document.createElement('button');
  stop.setAttribute('aria-label', label);
  if (icon) stop.innerHTML = '<svg viewBox="0 0 24 24"><rect x="7" y="7" width="10" height="10" rx="2"></rect></svg>';
  form.append(stop);
  return stop;
}

// Simulate ChatGPT generating a brand-new reply: the Stop control appears, the
// reply node streams in, then the Stop control goes and the reply's own action
// bar (its Read aloud button) appears. The caller settles the thread afterward.
//   outcome 'reply' (normal), 'none' (error: no assistant node at all),
//   'nobutton' (assistant node, never gets a Read aloud button), 'userstop'
//   (the user clicks Stop; the partial reply still gets its action bar).
//   onMid runs halfway through streaming (e.g. a URL commit).
async function generateReply(app, id, { clicks = [], menu = false, outcome = 'reply', streamMs = 300, onMid, sendClick = false, makeStop = addStop, idAttr = 'data-message-id' } = {}) {
  const doc = app.window.document;
  if (sendClick) {
    // The user presses Send: a recent click, in a button outside any message.
    let send = doc.querySelector('button[aria-label="Send prompt"]');
    if (!send) {
      send = doc.createElement('button');
      send.setAttribute('aria-label', 'Send prompt');
      doc.body.append(send);
    }
    send.click();
  }
  const stop = makeStop(app);
  const reply = outcome === 'none' ? null : addReplyWithId(app, id, { clicks, menu, withButton: false, idAttr });
  const steps = Math.max(1, Math.round(streamMs / 100));
  for (let i = 0; i < steps; i++) {
    if (reply) reply.turn.appendChild(doc.createTextNode('tok '));
    else app.player().before(doc.createTextNode('tok ')); // streaming text with no assistant node
    await tick(100);
    if (onMid && i === Math.floor(steps / 2)) await onMid();
  }
  if (outcome === 'userstop') stop.click();
  stop.remove();
  if (reply && outcome !== 'nobutton') reply.toolbar.appendChild(reply.trigger); // the action bar appears
  return reply;
}

// Read a reply the way the user would (records the button label so Autoplay can
// find a new reply's own Read aloud), then end the clip and let the player
// close so the watch is idle. Autoplay is turned on while the clip is still
// visible so the toggle isn't clicked on the hidden (inert) player.
async function primeAutoplay(app, reply, { requestId = 'ra-1' } = {}) {
  reply.trigger.click();
  if (reply.trigger.getAttribute('aria-label') === 'More actions') {
    app.window.document.querySelector('[role="menuitem"]').click(); // pick Read aloud from the opened menu
  }
  const audio = await app.loadClip(requestId);
  app.$('.continuous-button').click(); // Autoplay on; the existing reply is pre-existing
  await end(app, audio);
  await tick(1100); // the chain finds no next reply yet, so the player closes: idle
}

// The Autoplay tests below wait across the player's 1 s, 1.5 s and 4 s timers.
// They run on a clock the test drives (loadTimed), so none depends on how busy
// the machine is (RT-107).
test('Autoplay: a brand-new reply is read once ChatGPT finishes generating it', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const a = addReplyWithId(app, 'a', { clicks });
  await primeAutoplay(app, a);
  await generateReply(app, 'b', { clicks }); // ChatGPT generates a brand-new reply
  await tick(1200); // the thread settles
  assert.deepEqual(clicks, ['read:a', 'read:b']);
});

test('Autoplay: a brand-new reply is read with ChatGPT’s new-layout Stop button (plain aria-label "Stop" in the composer, ids on data-dil-message-id)', async (t) => {
  // The 2026-12 layout: the Stop control is a bare composer button (no
  // data-testid) and message ids live on data-dil-message-id, not
  // data-message-id. Autoplay must still see the generation and read the reply.
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const a = addReplyWithId(app, 'a', { clicks, idAttr: 'data-dil-message-id' });
  await primeAutoplay(app, a);
  await generateReply(app, 'b', { clicks, makeStop: addComposerStop, idAttr: 'data-dil-message-id' });
  await tick(1200);
  assert.deepEqual(clicks, ['read:a', 'read:b'], 'the new reply is read once the composer Stop disappears');
});

test('Autoplay: the aria-label-only Stop selector still works (no data-testid)', async (t) => {
  // The older layer: a plain button[aria-label="Stop generating"] with no
  // data-testid must keep marking a generation for the shared detector.
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const a = addReplyWithId(app, 'a', { clicks });
  await primeAutoplay(app, a);
  const makeStop = (app) => {
    const s = app.window.document.createElement('button');
    s.setAttribute('aria-label', 'Stop generating');
    app.window.document.body.append(s);
    return s;
  };
  await generateReply(app, 'b', { clicks, makeStop });
  await tick(1200);
  assert.deepEqual(clicks, ['read:a', 'read:b']);
});

test('Autoplay off: a brand-new reply is not auto-read', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const a = addReplyWithId(app, 'a', { clicks });
  a.trigger.click();
  await end(app, await app.loadClip('ra-1')); // Autoplay never turned on
  await tick(1100);
  await generateReply(app, 'b', { clicks });
  await tick(1200);
  assert.deepEqual(clicks, ['read:a'], 'nothing is auto-read while Autoplay is off');
});

test('Autoplay: a node appearing without a generation is not read; one with a generation is', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const a = addReplyWithId(app, 'a', { clicks });
  await primeAutoplay(app, a);
  // A reply node simply appears (lazy mount / re-render), no Stop control
  addReplyWithId(app, 'b', { clicks });
  await tick(1200);
  assert.deepEqual(clicks, ['read:a'], 'no generation observed: not read');
  // A reply that actually streamed from a generation is read
  await generateReply(app, 'c', { clicks });
  await tick(1200);
  assert.deepEqual(clicks, ['read:a', 'read:c'], 'a generated reply is read');
});

test('Autoplay: replies that render after the content script starts (load-time hydration) are not auto-read', async (t) => {
  // Autoplay already on, label remembered; the conversation fetches and renders
  // after the script is running — no generation, so nothing is read.
  const app = await loadTimed({ storage: PREFS_ON });
  t.after(app.close);
  const clicks = [];
  await tick(300);
  addReplyWithId(app, 'old-1', { clicks });
  addReplyWithId(app, 'old-2', { clicks });
  await tick(1300);
  assert.deepEqual(clicks, [], 'late-hydrated replies are not auto-read');
});

test('Autoplay: a slow chat switch with a late mount is not auto-read', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const a = addReplyWithId(app, 'a', { clicks });
  await primeAutoplay(app, a);
  app.window.history.pushState({}, '', '/c/other');
  a.turn.remove(); // the old thread unmounts; a skeleton shows
  await tick(1300); // quiet while the new conversation loads (an empty thread)
  addReplyWithId(app, 'x1', { clicks }); // its pre-existing turns mount, no generation
  addReplyWithId(app, 'x2', { clicks });
  await tick(1300);
  assert.deepEqual(clicks, ['read:a'], 'the other conversation is not auto-read');
});

test('Autoplay: a branch switch (sibling reply, no generation) is not auto-read', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const a = addReplyWithId(app, 'a', { clicks });
  await primeAutoplay(app, a);
  a.turn.remove();
  addReplyWithId(app, 'a-older-branch', { clicks }); // "previous response": a pre-existing sibling, no generation
  await tick(1300);
  assert.deepEqual(clicks, ['read:a'], 'a branch swap is not auto-read');
});

test('Autoplay: the first reply of a brand-new chat (/ → /c/<id> mid-stream) is read', async (t) => {
  const app = await loadTimed({ url: 'https://chatgpt.com/', storage: PREFS_ON });
  t.after(app.close);
  const clicks = [];
  await tick(200);
  const doc = app.window.document;
  // The user sends a prompt: the prompt node appears, generation starts, and the
  // URL commits from / to /c/<id> while the first reply streams.
  const stop = addStop(app);
  const prompt = doc.createElement('div');
  prompt.setAttribute('data-message-id', 'u1');
  doc.body.insertBefore(prompt, app.player());
  await tick(100);
  app.window.history.replaceState({}, '', '/c/brand-new');
  const r = addReplyWithId(app, 'r1', { clicks, withButton: false });
  r.turn.appendChild(doc.createTextNode('streaming…'));
  await tick(300);
  stop.remove();
  r.toolbar.appendChild(r.trigger);
  await tick(1300);
  assert.deepEqual(clicks, ['read:r1'], 'the first reply of a new chat is read');
});

test('Autoplay: a new reply is not read while still generating; read once it ends', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const a = addReplyWithId(app, 'a', { clicks });
  await primeAutoplay(app, a);
  const stop = addStop(app);
  const b = addReplyWithId(app, 'b', { clicks, withButton: false });
  b.turn.appendChild(app.window.document.createTextNode('streaming…'));
  await tick(1300);
  assert.deepEqual(clicks, ['read:a'], 'not read while the Stop control is present');
  stop.remove();
  b.toolbar.appendChild(b.trigger);
  await tick(1300);
  assert.deepEqual(clicks, ['read:a', 'read:b'], 'read once generation ends');
});

test('Autoplay: after generation ends, a reply whose text is still changing is not read until it settles', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const a = addReplyWithId(app, 'a', { clicks });
  await primeAutoplay(app, a);
  const stop = addStop(app);
  const b = addReplyWithId(app, 'b', { clicks, withButton: false });
  await tick(300); // generation seen
  stop.remove();
  b.toolbar.appendChild(b.trigger);
  // Text keeps arriving (a trailing render) within the settle window: the timer resets
  for (let i = 0; i < 4; i++) {
    b.turn.appendChild(app.window.document.createTextNode('t' + i));
    await tick(400);
  }
  assert.deepEqual(clicks, ['read:a'], 'not read while the text is still changing');
  await tick(1200);
  assert.deepEqual(clicks, ['read:a', 'read:b'], 'read once it settles');
});

test('Autoplay: a new reply arriving while a clip is in progress is queued, played on ended, not interrupting', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const a = addReplyWithId(app, 'a', { clicks });
  a.trigger.click();
  const audio = await app.loadClip('ra-1'); // reply a is bound and in progress
  app.$('.continuous-button').click(); // Autoplay on
  audio.pause(); // the user pauses mid-clip (the player stays bound)
  await tick(1600); // the user's Read aloud click ages past the "own click" window
  await generateReply(app, 'b', { clicks }); // a reply is generated while the clip is bound
  await tick(1300);
  assert.deepEqual(clicks, ['read:a'], 'the current clip is not interrupted');
  assert.equal(app.player().classList.contains('hidden'), false, 'the player stays open');
  await end(app, audio);
  assert.deepEqual(clicks, ['read:a', 'read:b'], 'the queued reply plays when the clip ends');
});

test('Autoplay: a queued reply is dropped when the user closes the player', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const a = addReplyWithId(app, 'a', { clicks });
  a.trigger.click();
  const audio = await app.loadClip('ra-1');
  app.$('.continuous-button').click();
  audio.pause();
  await tick(1600); // the user's Read aloud click ages past the "own click" window
  await generateReply(app, 'b', { clicks }); // queued while the clip is bound
  await tick(1300);
  assert.deepEqual(clicks, ['read:a'], 'still queued, not read');
  app.$('.close-button').click(); // the user closes: wants silence
  await end(app, audio); // the clip's ended still fires
  await tick(1300);
  assert.deepEqual(clicks, ['read:a'], 'the queued reply is dropped');
  // The drop must be durable: a later, unrelated clip's ended must not resurrect it.
  const c = addReplyWithId(app, 'c', { clicks });
  c.trigger.click();
  const audio2 = await app.loadClip('ra-2');
  await end(app, audio2);
  await tick(300);
  assert.ok(!clicks.includes('read:b'), 'the stale queued reply is never resurrected');
});

test('Autoplay: a loading clip (no audio bound yet) blocks the auto-start', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const a = addReplyWithId(app, 'a', { clicks });
  await primeAutoplay(app, a);
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-2', { fromClick: false }); // a clip is loading
  await generateReply(app, 'b', { clicks });
  await tick(1300);
  assert.deepEqual(clicks, ['read:a'], 'a new reply is not started while a clip is loading');
});

test('Autoplay: an auto-start click that starts nothing recovers after the timeout', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const a = addReplyWithId(app, 'a', { clicks });
  await primeAutoplay(app, a);
  await generateReply(app, 'b', { clicks }); // the watch clicks b, but ChatGPT sends no request
  await tick(1300);
  assert.deepEqual(clicks, ['read:a', 'read:b'], 'b was clicked');
  // autoAdvancing is now stuck until the timeout fires
  await tick(ADVANCE_TIMEOUT + 500);
  assert.ok(
    app.warnings.some((w) => w.includes('did not start')),
    'it warns the reply did not start',
  );
  // One miss can be a slow page: the label is kept (RT-114; two in a row forget it, see below)
  assert.notEqual(app.window.localStorage.getItem('chatgpt-read-aloud-controls:readaloud'), null, 'the label is kept after one miss');
  // Recovered: the user's own next clip is treated as their action (focuses play),
  // not as a stuck auto-advance.
  const c = app.window.document.querySelector('[data-message-id="a"] button[aria-label="Read aloud"]');
  keyboardMode(app);
  c.click();
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-9', { fromClick: true });
  app.addAudio('ra-9');
  await app.send('SYNTHESIZE_REQUEST_COMPLETED', 'ra-9');
  await tick(150);
  assert.equal(app.window.document.activeElement, app.$('.play-pause-button'), 'a user-started clip focuses play');
});

test('Autoplay: the menu path ("More actions") opens and reads a new reply', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const a = addReplyWithId(app, 'a', { menu: true, clicks });
  await primeAutoplay(app, a);
  await generateReply(app, 'b', { menu: true, clicks });
  await tick(1300);
  assert.deepEqual(clicks, ['more:a', 'read:a', 'more:b', 'read:b'], 'the menu item is opened and clicked');
});

test('Autoplay: a stuck menu-path click (item never appears) is closed by the recovery', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const doc = app.window.document;
  // Prime via the menu path so the remembered signature has a menu-item label.
  const a = addReplyWithId(app, 'a', { menu: true, clicks });
  await primeAutoplay(app, a);
  // A new reply whose "More actions" button opens a menu that never offers the
  // Read aloud item (ChatGPT changed it), so the click starts nothing.
  const turn = doc.createElement('div');
  turn.setAttribute('data-message-id', 'b');
  const toolbar = doc.createElement('div');
  const more = doc.createElement('button');
  more.setAttribute('aria-label', 'More actions');
  let escapes = 0;
  let panel = null;
  more.addEventListener('click', () => {
    panel = doc.createElement('div');
    panel.setAttribute('role', 'menu');
    const item = doc.createElement('div');
    item.setAttribute('role', 'menuitem');
    item.setAttribute('aria-label', 'Share'); // not "Read aloud"
    panel.append(item);
    panel.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        escapes++;
        panel.remove();
      }
    });
    doc.body.append(panel);
  });
  const stop = addStop(app);
  toolbar.append(more);
  turn.append(toolbar);
  doc.body.insertBefore(turn, app.player());
  await tick(300);
  stop.remove();
  await tick(1300); // the watch clicks "More actions"; the item never matches
  assert.ok(panel && panel.isConnected, 'the menu is still open (the item never appeared)');
  await tick(ADVANCE_TIMEOUT + 400); // the recovery fires
  assert.equal(panel.isConnected, false, 'the recovery closes the menu it opened');
  assert.equal(escapes, 1, 'via a single Escape to the menu');
});

test('Autoplay: the menu path keeps composer focus even when the menu returns focus after the item click', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const doc = app.window.document;
  const a = addReplyWithId(app, 'a', { menu: true, clicks });
  await primeAutoplay(app, a);
  const composer = doc.createElement('div');
  composer.setAttribute('contenteditable', 'true');
  doc.body.insertBefore(composer, app.player());
  composer.focus();
  // A reply whose menu opens late (so the item is clicked on a later poll) and
  // returns focus to its trigger one frame after the item click.
  const turn = doc.createElement('div');
  turn.setAttribute('data-message-id', 'b');
  const toolbar = doc.createElement('div');
  const more = doc.createElement('button');
  more.setAttribute('aria-label', 'More actions');
  more.addEventListener('click', () => {
    app.window.setTimeout(() => { // (the page's own timer, so it runs on the page's clock)
      const panel = doc.createElement('div');
      panel.setAttribute('role', 'menu');
      const item = doc.createElement('div');
      item.setAttribute('role', 'menuitem');
      item.setAttribute('aria-label', 'Read aloud');
      item.addEventListener('click', () => {
        clicks.push('read:b');
        panel.remove();
        more.focus(); // the menu returns focus to its trigger
        app.window.requestAnimationFrame(() => more.focus()); // ...and again a frame later
      });
      panel.append(item);
      doc.body.append(panel);
    }, 120); // opens after clickMenuItem's first poll
  });
  const stop = addStop(app);
  toolbar.append(more);
  turn.append(toolbar);
  doc.body.insertBefore(turn, app.player());
  await tick(300);
  stop.remove();
  await tick(1300);
  assert.ok(clicks.includes('read:b'), 'the reply is read via the delayed menu');
  await tick(100);
  assert.equal(app.window.document.activeElement, composer, 'focus is back in the composer, not the menu trigger');
});

test('Autoplay: enabling it in another tab starts the watch (storage event)', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const a = addReplyWithId(app, 'a', { clicks });
  a.trigger.click();
  await app.loadClip('ra-1');
  app.$('.close-button').click(); // read once (records the label), Autoplay still off
  await tick(1600); // the user's click is well in the past
  // another tab turns Autoplay on
  app.window.localStorage.setItem(
    'chatgpt-read-aloud-controls:prefs',
    JSON.stringify({ speed: 1, volume: 1, muted: false, continuous: true, followAlong: true }),
  );
  app.window.dispatchEvent(new app.window.StorageEvent('storage', { key: 'chatgpt-read-aloud-controls:prefs' }));
  await generateReply(app, 'b', { clicks });
  await tick(1300);
  assert.deepEqual(clicks, ['read:a', 'read:b'], 'a new reply is read after Autoplay is enabled in another tab');
});

test('Autoplay: the Web Locks guard lets only one tab auto-read a new reply', async (t) => {
  // One lock manager shared by two tabs (both closures use the same held-set):
  // ifAvailable grants only when free, and holds the lock until the callback's
  // promise settles (it never does here, mirroring a clip that keeps playing).
  const held = new Set();
  const makeLocks = () => ({
    request: (name, _opts, cb) => Promise.resolve().then(() => cb(held.has(name) ? null : (held.add(name), { name }))),
  });
  const clock = virtualClock(); // one clock for both tabs
  const first = await loadTimed({ storage: PREFS_ON, locks: makeLocks(), clock });
  const second = await loadTimed({ storage: PREFS_ON, locks: makeLocks(), clock });
  t.after(first.close);
  t.after(second.close);
  const c1 = [];
  const c2 = [];
  await generateReply(first, 'b', { clicks: c1 });
  await generateReply(second, 'b', { clicks: c2 });
  await tick(1300);
  assert.deepEqual(c1, ['read:b'], 'the first tab auto-reads');
  assert.deepEqual(c2, [], 'the second tab holds off (lock held)');
});

test('stored label: persisted only while Autoplay is on, removed when off', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const KEY = 'chatgpt-read-aloud-controls:readaloud';
  const a = addReplyWithId(app, 'a', {});
  a.trigger.click();
  await app.loadClip('ra-1'); // read with Autoplay off
  assert.equal(app.window.localStorage.getItem(KEY), null, 'not persisted while Autoplay is off');
  app.$('.continuous-button').click(); // Autoplay on
  assert.equal(JSON.parse(app.window.localStorage.getItem(KEY)).label, 'Read aloud', 'persisted once on');
  app.$('.continuous-button').click(); // Autoplay off again
  assert.equal(app.window.localStorage.getItem(KEY), null, 'removed when turned off');
});

test('stored label: a stray labelled button clicked before the request is never stored', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const KEY = 'chatgpt-read-aloud-controls:readaloud';
  const a = addReplyWithId(app, 'a', {});
  a.trigger.click();
  await app.loadClip('ra-1');
  app.$('.continuous-button').click(); // Autoplay on; label is 'Read aloud'
  // A stray labelled button (not inside any message) is clicked, then a request
  // for the same message arrives.
  const stray = app.window.document.createElement('button');
  stray.setAttribute('aria-label', 'Remove file: tax-return-2026-jane-doe.pdf');
  app.window.document.body.append(stray);
  a.trigger.click();
  stray.click();
  await app.loadClip('ra-2');
  assert.equal(JSON.parse(app.window.localStorage.getItem(KEY)).label, 'Read aloud', 'the stray label is not stored');
});

test('stored label: an over-long label is not stored', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const KEY = 'chatgpt-read-aloud-controls:readaloud';
  const a = addReplyWithId(app, 'a', { label: 'x'.repeat(200) });
  a.trigger.click();
  await app.loadClip('ra-1');
  app.$('.continuous-button').click();
  assert.equal(app.window.localStorage.getItem(KEY), null, 'an over-long label is not stored');
});

test('stored label: a Copy click inside the same message before the request never overwrites it', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const KEY = 'chatgpt-read-aloud-controls:readaloud';
  const a = addReplyWithId(app, 'a', {});
  a.trigger.click();
  await app.loadClip('ra-1');
  app.$('.continuous-button').click(); // label is 'Read aloud'
  // The user clicks Read aloud then Copy (both inside message 'a') before the request.
  const copy = a.turn.querySelector('button[aria-label="Copy"]');
  a.trigger.click();
  copy.click();
  await app.loadClip('ra-2');
  assert.equal(JSON.parse(app.window.localStorage.getItem(KEY)).label, 'Read aloud', 'the Copy label is not stored');
});

test('Autoplay: a generation that ends without a new readable reply reads nothing', async (t) => {
  const app = await loadTimed({ storage: PREFS_ON });
  t.after(app.close);
  const clicks = [];
  await tick(300);
  // Two replies render after the script starts (late hydration): pre-existing.
  addReplyWithId(app, 'old-1', { clicks });
  addReplyWithId(app, 'old-2', { clicks });
  await tick(1300);
  // A generation runs but produces no assistant reply (an error / empty turn).
  await generateReply(app, 'n1', { clicks, outcome: 'none' });
  await tick(1300);
  assert.deepEqual(clicks, [], 'no old reply is read when the generation produced nothing new');
});

test('Autoplay: a new reply with no Read aloud button reads nothing (not an older reply)', async (t) => {
  const app = await loadTimed({ storage: PREFS_ON });
  t.after(app.close);
  const clicks = [];
  await tick(300);
  addReplyWithId(app, 'old-1', { clicks });
  addReplyWithId(app, 'old-2', { clicks });
  await tick(1300);
  await generateReply(app, 'img', { clicks, outcome: 'nobutton' }); // e.g. an image-only reply
  await tick(1300);
  assert.deepEqual(clicks, [], 'an older reply is not read in place of the button-less new one');
});

test('Autoplay: the first reply of a new project/GPT chat is read (/g/… → /g/…/c/<id>)', async (t) => {
  const app = await loadTimed({ url: 'https://chatgpt.com/g/g-p-abc/project', storage: PREFS_ON });
  t.after(app.close);
  const clicks = [];
  await tick(300);
  await generateReply(app, 'r1', {
    clicks,
    onMid: async () => app.window.history.replaceState({}, '', '/g/g-p-abc/c/brand-new'),
  });
  await tick(1300);
  assert.deepEqual(clicks, ['read:r1'], 'the project chat first reply is read across the /c/<id> commit');
});

test('Autoplay: switching to another chat mid-stream does not read it', async (t) => {
  const app = await loadTimed({ url: 'https://chatgpt.com/', storage: PREFS_ON });
  t.after(app.close);
  const clicks = [];
  const doc = app.window.document;
  await tick(300);
  const stop = addStop(app);
  const prompt = doc.createElement('div');
  prompt.setAttribute('data-message-id', 'u1');
  doc.body.insertBefore(prompt, app.player());
  await tick(100);
  app.window.history.replaceState({}, '', '/c/brand-new');
  const r = addReplyWithId(app, 'r1', { clicks, withButton: false });
  for (let i = 0; i < 3; i++) {
    r.turn.appendChild(doc.createTextNode('tok'));
    await tick(100);
  }
  // The user clicks another conversation in the sidebar while it streams.
  app.window.history.pushState({}, '', '/c/old');
  prompt.remove();
  r.turn.remove();
  stop.remove();
  addReplyWithId(app, 'old-1', { clicks });
  addReplyWithId(app, 'old-2', { clicks });
  await tick(1300);
  assert.deepEqual(clicks, [], 'the chat switched to is not auto-read');
});

// ---- ChatGPT keeps recently opened chats in the page, hidden (RT-161) ----
// Seen live 2026-12-27: a chat switch no longer removes the old chat's nodes;
// its wrapper gets display:none and stays, before or after the open chat.
function hideInWrapper(app, nodes, { after = false } = {}) {
  const doc = app.window.document;
  const wrapper = doc.createElement('div');
  wrapper.append(...nodes);
  wrapper.setAttribute('style', 'display: none !important');
  if (after) doc.body.append(wrapper);
  else doc.body.prepend(wrapper);
  return wrapper;
}

test('RT-161: Autoplay does not go on to replies of another chat kept hidden in the page', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const a = addReplyWithId(app, 'a', { clicks });
  addReplyWithId(app, 'b', { clicks });
  const other = addReplyWithId(app, 'other', { clicks });
  hideInWrapper(app, [other.turn], { after: true });
  a.trigger.click();
  const audio = await app.loadClip('ra-1');
  app.$('.continuous-button').click();
  await end(app, audio);
  await tick(200);
  assert.deepEqual(clicks, ['read:a', 'read:b'], 'the next reply of this chat is read');
  await end(app, await app.loadClip('ra-2'));
  await tick(1300);
  assert.deepEqual(clicks, ['read:a', 'read:b'], 'the hidden chat is not');
});

test('RT-161: a reply whose toolbar is hidden, in a chat that is shown, is still read next', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const a = addReplyWithId(app, 'a', { clicks });
  const b = addReplyWithId(app, 'b', { clicks });
  b.toolbar.style.display = 'none'; // e.g. shown on hover only
  a.trigger.click();
  const audio = await app.loadClip('ra-1');
  app.$('.continuous-button').click();
  await end(app, audio);
  await tick(200);
  assert.deepEqual(clicks, ['read:a', 'read:b']);
});

test('RT-125: Autoplay reads the very next reply when older ones left the page and this one was re-rendered', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const [a, b, c] = ['a', 'b', 'c'].map((id) => addReplyWithId(app, id, { clicks }));
  c.trigger.click();
  const audio = await app.loadClip('ra-1');
  app.$('.continuous-button').click();
  for (const { turn } of [a, b, c]) turn.remove(); // ChatGPT keeps only what is near the view
  for (const id of ['c', 'd', 'e', 'f']) addReplyWithId(app, id, { clicks });
  await end(app, audio);
  await tick(200);
  assert.deepEqual(clicks, ['read:c', 'read:d']);
});

test('RT-161: a new reply is noticed when a hidden chat\u2019s composer comes first in the page', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const old = composerForm(app);
  old.className = 'old-composer';
  hideInWrapper(app, [old]);
  const a = addReplyWithId(app, 'a', { clicks });
  await primeAutoplay(app, a);
  await generateReply(app, 'b', { clicks, makeStop: addComposerStop });
  await tick(1300);
  assert.deepEqual(clicks, ['read:a', 'read:b']);
});

test('RT-161: a hidden chat that is still generating does not hold back a new reply here', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  hideInWrapper(app, [addStop(app)]);
  const a = addReplyWithId(app, 'a', { clicks });
  await primeAutoplay(app, a);
  await generateReply(app, 'b', { clicks });
  await tick(1300);
  assert.deepEqual(clicks, ['read:a', 'read:b']);
});

test('RT-161: switching chats mid-stream reads nothing when the old chat is hidden, not removed', async (t) => {
  const app = await loadTimed({ url: 'https://chatgpt.com/', storage: PREFS_ON });
  t.after(app.close);
  const clicks = [];
  const doc = app.window.document;
  await tick(300);
  const stop = addStop(app);
  const prompt = doc.createElement('div');
  prompt.setAttribute('data-message-id', 'u1');
  doc.body.insertBefore(prompt, app.player());
  await tick(100);
  app.window.history.replaceState({}, '', '/c/brand-new');
  const r = addReplyWithId(app, 'r1', { clicks, withButton: false });
  for (let i = 0; i < 3; i++) {
    r.turn.appendChild(doc.createTextNode('tok'));
    await tick(100);
  }
  app.window.history.pushState({}, '', '/c/old');
  hideInWrapper(app, [prompt, r.turn, stop]);
  addReplyWithId(app, 'old-1', { clicks });
  addReplyWithId(app, 'old-2', { clicks });
  await tick(1300);
  assert.deepEqual(clicks, [], 'the chat switched to is not auto-read');
});

test('Autoplay: a reply the user stopped (ChatGPT Stop) is not auto-read', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const a = addReplyWithId(app, 'a', { clicks });
  await primeAutoplay(app, a);
  await generateReply(app, 'partial', { clicks, outcome: 'userstop' });
  await tick(1300);
  const soon = clicks.slice();
  // Later, any page mutation (the user typing the next prompt) must not read it.
  const typed = app.window.document.createElement('p');
  typed.textContent = 'next prompt';
  app.window.document.body.insertBefore(typed, app.player());
  await tick(1300);
  assert.deepEqual(soon, ['read:a'], 'not read right after the user stops');
  assert.deepEqual(clicks, ['read:a'], 'and not read on later activity either');
});

test('Autoplay: a reply the user stopped via the new-layout Stop button is not auto-read', async (t) => {
  // Pressing ChatGPT's new composer Stop (plain aria-label "Stop", no
  // data-testid) must still mark the generation user-stopped.
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const a = addReplyWithId(app, 'a', { clicks, idAttr: 'data-dil-message-id' });
  await primeAutoplay(app, a);
  await generateReply(app, 'partial', { clicks, outcome: 'userstop', makeStop: addComposerStop, idAttr: 'data-dil-message-id' });
  await tick(1300);
  const soon = clicks.slice();
  // Later activity (the user typing the next prompt) must not revive the read.
  const typed = app.window.document.createElement('p');
  typed.textContent = 'next prompt';
  app.window.document.body.insertBefore(typed, app.player());
  await tick(1300);
  assert.deepEqual(soon, ['read:a'], 'not read right after the user stops');
  assert.deepEqual(clicks, ['read:a'], 'and not read on later activity either');
});

test('Autoplay: stopping a reply then regenerating reads the new reply (only the stopped one is skipped)', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const a = addReplyWithId(app, 'a', { clicks });
  await primeAutoplay(app, a);
  await generateReply(app, 'partial', { clicks, outcome: 'userstop' }); // the user stops this one
  await tick(300); // less than the settle: the regeneration starts right away
  app.window.document.querySelector('[data-message-id="partial"]')?.remove();
  await generateReply(app, 'redo', { clicks }); // regenerated a fresh reply
  await tick(1300);
  assert.deepEqual(clicks, ['read:a', 'read:redo'], 'the stopped reply is skipped, the regenerated one is read');
});

test('Autoplay: a reply that finishes within the user-click window is read once the window passes', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const a = addReplyWithId(app, 'a', { clicks });
  await primeAutoplay(app, a);
  // A fast reply finishes right after the user clicks Send (a recent click).
  await generateReply(app, 'fast', { clicks, sendClick: true, streamMs: 200 });
  await tick(300);
  assert.deepEqual(clicks, ['read:a'], 'held back while the click is recent');
  await tick(2600); // the click window (1.5 s) passes; the rescheduled scan re-runs on its own
  assert.deepEqual(clicks, ['read:a', 'read:fast'], 'read once the window passes, without any further mutation');
});

test('Autoplay: keeps page order — [r1, r2] with r3 generated mid-r1 reads r2 then r3', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const r1 = addReplyWithId(app, 'r1', { clicks });
  addReplyWithId(app, 'r2', { clicks });
  r1.trigger.click();
  const a1 = await app.loadClip('ra-1');
  app.$('.continuous-button').click();
  await tick(1600);
  await generateReply(app, 'r3', { clicks }); // a brand-new reply arrives while r1 plays
  await tick(1300);
  await end(app, a1);
  assert.deepEqual(clicks, ['read:r1', 'read:r2'], 'the next reply on the page (r2) plays first');
  await end(app, await app.loadClip('ra-2'));
  assert.deepEqual(clicks, ['read:r1', 'read:r2', 'read:r3'], 'then the queued new reply (r3)');
  await end(app, await app.loadClip('ra-3'));
  await tick(100);
  assert.deepEqual(clicks, ['read:r1', 'read:r2', 'read:r3'], 'nothing is skipped or read twice');
});

test('Autoplay: the queue reads the new reply when the page-order chain cannot advance', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const a = addReplyWithId(app, 'a', { clicks });
  a.trigger.click();
  const audio = await app.loadClip('ra-1'); // source = reply a (its own clip)
  app.$('.continuous-button').click();
  await tick(1600);
  await generateReply(app, 'b', { clicks }); // queued while a's clip is bound
  await tick(1300);
  assert.deepEqual(clicks, ['read:a'], 'still queued, not read');
  // The source reply is re-rendered away, so playNextReply finds no next button.
  a.turn.remove();
  await end(app, audio);
  assert.deepEqual(clicks, ['read:a', 'read:b'], 'the queued reply plays as the fallback');
});

test('Autoplay: typing in the composer does not delay reading a finished reply', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const a = addReplyWithId(app, 'a', { clicks });
  await primeAutoplay(app, a);
  const composer = app.window.document.createElement('div');
  composer.setAttribute('contenteditable', 'true');
  app.window.document.body.insertBefore(composer, app.player());
  await generateReply(app, 'n1', { clicks });
  // Keep typing in the composer; it must not keep pushing the settle scan back.
  for (let i = 0; i < 4; i++) {
    composer.appendChild(app.window.document.createTextNode('x'));
    await tick(300);
  }
  assert.deepEqual(clicks, ['read:a', 'read:n1'], 'the reply is read despite ongoing typing');
});

test('Autoplay: a new-reply start does not scroll the page and keeps composer focus', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const a = addReplyWithId(app, 'a', { clicks });
  await primeAutoplay(app, a);
  const composer = app.window.document.createElement('div');
  composer.setAttribute('contenteditable', 'true');
  app.window.document.body.insertBefore(composer, app.player());
  composer.focus();
  let scrolled = false;
  const b = await generateReply(app, 'b', { clicks });
  b.trigger.scrollIntoView = () => {
    scrolled = true;
  };
  await tick(1300);
  assert.ok(clicks.includes('read:b'), 'the new reply is read');
  assert.equal(scrolled, false, 'the reply is not scrolled into view on a new-reply start');
  assert.equal(app.window.document.activeElement, composer, 'focus stays in the composer');
});

test('Autoplay: an unrelated prefs change in another tab mid-generation does not drop the reply', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const a = addReplyWithId(app, 'a', { clicks });
  await primeAutoplay(app, a);
  // While ChatGPT is generating, another tab changes the volume (a prefs write,
  // Autoplay unchanged). This must not reset the watch (which would seed the
  // in-progress reply as pre-existing and clear the generation evidence).
  await generateReply(app, 'b', {
    clicks,
    onMid: async () => {
      app.window.localStorage.setItem(
        'chatgpt-read-aloud-controls:prefs',
        JSON.stringify({ speed: 1, volume: 0.5, muted: false, continuous: true, followAlong: true }),
      );
      app.window.dispatchEvent(new app.window.StorageEvent('storage', { key: 'chatgpt-read-aloud-controls:prefs' }));
    },
  });
  await tick(1300);
  assert.deepEqual(clicks, ['read:a', 'read:b'], 'the reply is still read despite the unrelated prefs change');
});

test('Autoplay: the timeout recovery does not close a menu the user opened (direct path)', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const doc = app.window.document;
  const a = addReplyWithId(app, 'a', { clicks });
  await primeAutoplay(app, a);
  // A direct-path new reply; the watch clicks it but no request follows (ChatGPT
  // changed its button), so the advance timeout will fire.
  await generateReply(app, 'b', { clicks });
  await tick(1300);
  // The user opens their own menu before the 4 s recovery fires.
  const menu = doc.createElement('div');
  menu.setAttribute('role', 'menu');
  const item = doc.createElement('div');
  item.setAttribute('role', 'menuitem');
  item.textContent = 'Rename';
  menu.append(item);
  let escapes = 0;
  menu.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      escapes++;
      menu.remove();
    }
  });
  doc.body.append(menu);
  await tick(ADVANCE_TIMEOUT + 400);
  const open = menu.isConnected;
  assert.equal(open, true, "the user's own menu is left open");
  assert.equal(escapes, 0, 'no Escape is sent to it');
});

test('privacy.md names every localStorage key the extension writes', () => {
  const srcDir = new URL('../src/', import.meta.url);
  const sources = ['index.ts', 'interceptor.ts', 'background.ts'].map((f) => readFileSync(new URL(f, srcDir), 'utf8'));
  const privacy = readFileSync(new URL('../privacy.md', import.meta.url), 'utf8');
  const keys = new Set();
  for (const src of sources) {
    // const NAME = 'chatgpt-read-aloud-controls:...'
    const consts = {};
    for (const m of src.matchAll(/const\s+([A-Z0-9_]+)\s*=\s*'(chatgpt-read-aloud-controls:[a-zA-Z-]+)'/g)) consts[m[1]] = m[2];
    // every localStorage.setItem(<arg>, ...)
    for (const m of src.matchAll(/localStorage\.setItem\(\s*([A-Za-z0-9_]+|'[^']*')/g)) {
      const arg = m[1];
      const key = arg.startsWith("'") ? arg.slice(1, -1) : consts[arg];
      if (key && key.startsWith('chatgpt-read-aloud-controls:')) keys.add(key);
    }
  }
  assert.ok(keys.size >= 5, `expected to find the written keys, found ${[...keys].join(', ')}`);
  for (const key of keys) {
    assert.ok(privacy.includes(key), `privacy.md must name the stored key ${key}`);
  }
});

// A keyboard user: the page's last input was a key, not the pointer
const keyboardMode = (app) =>
  app.window.document.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));

test('the closed player is inert, and a keyboard close returns focus to where it was', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  assert.equal(app.player().inert, true, 'inert before any clip');
  // A page element holds focus (e.g. the Read aloud button the user pressed)
  const trigger = app.window.document.createElement('button');
  app.window.document.body.appendChild(trigger);
  trigger.focus();
  keyboardMode(app);
  await app.loadClip();
  await tick(150); // the player pulls focus to play
  assert.equal(app.player().inert, false);
  assert.ok(app.player().contains(app.window.document.activeElement), 'focus moved into the player');
  app.$('.close-button').click();
  assert.equal(app.player().inert, true);
  assert.equal(app.window.document.activeElement, trigger, 'focus returns to where it was');
});

test('a clip ending returns a keyboard user to where they were before the player opened', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const trigger = app.window.document.createElement('button');
  app.window.document.body.appendChild(trigger);
  trigger.focus();
  keyboardMode(app);
  const audio = await app.loadClip();
  await tick(150);
  assert.ok(app.player().contains(app.window.document.activeElement), 'focus moved into the player');
  await end(app, audio); // the clip ends
  await tick(1100); // the player auto-closes about a second later
  assert.ok(app.player().classList.contains('hidden'), 'player closed');
  assert.equal(app.window.document.activeElement, trigger, 'focus handed back on clip end');
});

test('a pointer close does not move focus (no scroll), and a clip ending leaves moved focus alone', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  // A mouse user: no return target is recorded, so closing just blurs
  const trigger = app.window.document.createElement('button');
  app.window.document.body.appendChild(trigger);
  trigger.focus();
  await app.loadClip(); // modality defaults to pointer
  await tick(150);
  app.$('.close-button').click();
  assert.notEqual(app.window.document.activeElement, trigger, 'pointer close does not restore focus');
  assert.ok(!app.player().contains(app.window.document.activeElement), 'focus left the player');

  // A keyboard user who then moves focus to the composer keeps it there on close
  const app2 = await loadPlayer();
  t.after(app2.close);
  keyboardMode(app2);
  const audio = await app2.loadClip();
  await tick(150);
  app2.$('#composer').focus(); // the user moved on
  await end(app2, audio);
  await tick(1100);
  assert.equal(app2.window.document.activeElement, app2.$('#composer'), 'focus stays where the user left it');
});

test('an error moves focus to Close when focus was in the player', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-1', { fromClick: true });
  await tick(150); // focus lands on play while it loads
  assert.ok(app.player().contains(app.window.document.activeElement), 'focus in the player');
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-1'); // a network failure, not a Stop
  assert.ok(app.shown('.error-message'));
  assert.equal(app.window.document.activeElement, app.$('.close-button'), 'focus moved to Close');
});

test('auto-advance never moves focus into the player and is not counted for the rating', async (t) => {
  const app = await loadPlayer({ runtimeId: 'bgilonanhcpkjfeldiaalcnmilafljac' }); // the store build counts plays
  t.after(app.close);
  const { buttons } = addReplies(app);
  app.$('.continuous-button').click();
  buttons[0].click();
  await end(app, await app.loadClip('ra-1'));
  const plays = () => JSON.parse(app.window.localStorage.getItem('chatgpt-read-aloud-controls:rating') ?? '{}').plays;
  const before = plays();
  assert.equal(before, 1, 'the user-started clip counted');
  buttons[1].focus(); // where the user is
  await app.loadClip('ra-2'); // started by continuous listening
  await tick(150);
  assert.equal(app.window.document.activeElement, buttons[1]);
  assert.equal(plays(), before);
});

test('play/pause pressed while a clip loads pauses it as soon as it arrives', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-1');
  assert.equal(await app.command('play-pause'), true);
  const audio = app.addAudio('ra-1');
  await app.send('SYNTHESIZE_REQUEST_COMPLETED', 'ra-1');
  assert.equal(audio.paused, true);
});

test('loading is announced to screen readers', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-1');
  assert.equal(app.$('#chatgpt-ra-playback-status').textContent, 'Loading audio');
});

test('a corrupt saved width never yields a NaN position', async (t) => {
  const app = await loadPlayer({ geometry: '{"width":"abc","left":50,"top":40}' });
  t.after(app.close);
  assert.equal(app.player().style.left, '50px'); // an invalid NaN value would leave it unset
});

test('continuous listening ignores a click that was not on the message being read', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { buttons, clicked } = addReplies(app);
  app.$('.continuous-button').click();
  buttons[0].click(); // e.g. a Copy-like button with a label, then a request for another message
  await end(app, await app.loadClip('ra-1', undefined, { fromClick: false }));
  assert.deepEqual(clicked, ['1']);
});

test('a click elsewhere after the Read aloud click means it is no longer the source', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { buttons, clicked } = addReplies(app);
  app.$('.continuous-button').click();
  buttons[0].click();
  app.window.document.body.click(); // an unlabelled click in between
  await end(app, await app.loadClip('ra-1'));
  assert.deepEqual(clicked, ['1']);
});

test('continuous listening follows Read aloud inside a "More actions" menu', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const doc = app.window.document;
  const clicked = [];
  // Each reply has a "More actions" button that opens a portalled menu
  const triggers = [1, 2].map((n) => {
    const more = doc.createElement('button');
    more.setAttribute('aria-label', 'More actions');
    more.addEventListener('click', () => {
      doc.querySelector('[role="menu"]')?.remove();
      const menu = doc.createElement('div');
      menu.setAttribute('role', 'menu');
      const item = doc.createElement('div');
      item.setAttribute('role', 'menuitem');
      item.textContent = 'Read aloud';
      item.addEventListener('click', () => clicked.push(n));
      menu.append(item);
      doc.body.append(menu);
    });
    doc.body.insertBefore(more, app.player());
    return more;
  });
  app.$('.continuous-button').click();
  triggers[0].click();
  doc.querySelector('[role="menuitem"]').click();
  await end(app, await app.loadClip('ra-1'));
  await tick(120); // the menu opens, then the item is clicked
  assert.deepEqual(clicked, [1, 2]);
});

test('continuous listening survives ChatGPT re-rendering the source button', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { buttons, clicked } = addReplies(app);
  app.$('.continuous-button').click();
  buttons[0].click();
  const audio = await app.loadClip('ra-1');
  const copy = buttons[0].cloneNode(true); // same button, new node
  buttons[0].replaceWith(copy);
  await end(app, audio);
  assert.deepEqual(clicked, ['1', '2']);
});

test('when the next reply does not start, the player says so and then closes', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const warnings = [];
  app.window.console.warn = (text) => warnings.push(text);
  const { buttons } = addReplies(app);
  app.$('.continuous-button').click();
  buttons[0].click();
  await end(app, await app.loadClip('ra-1')); // clicks reply 2, but no request follows
  // While waiting for the (never-arriving) next reply, the idle player folds…
  await tick(1700);
  assert.ok(app.player().classList.contains('mini'), 'folds to mini while waiting');
  // …then the advance timeout (ADVANCE_TIMEOUT_MS = 4 s) fires and shows the error.
  await tick(2400);
  assert.match(app.$('.error-text').textContent, /next reply/);
  assert.equal(warnings.length, 1);
  assert.ok(!app.player().classList.contains('hidden'), 'the notice shows first');
  assert.ok(!app.player().classList.contains('mini'), 'the error reopens the player full size (expand on error)');
  // An error holds the player open against a fresh idle fold (the hasError guard)
  app.player().dispatchEvent(new app.window.Event('pointerleave'));
  await tick(1600);
  assert.ok(!app.player().classList.contains('mini'), 'stays full while the error shows');
  await tick(4100);
  assert.ok(app.player().classList.contains('hidden'));
});

test('a shortcut that arrives after the worker gave up on this tab is ignored', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const audio = await app.loadClip();
  audio.currentTime = 20;
  assert.equal(await app.command('rewind', { deadline: Date.now() - 1 }), 'no reply');
  assert.equal(audio.currentTime, 20);
});

test('every player style rule is scoped to the player, so none reaches ChatGPT', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const sheet = [...app.window.document.styleSheets].find((s) =>
    [...s.cssRules].some((r) => r.selectorText?.includes('#custom-chatgpt-audio-player')),
  );
  const unscoped = [];
  const walk = (rules) => {
    for (const rule of rules) {
      if (rule.cssRules && !rule.selectorText) {
        if (!rule.name) walk(rule.cssRules); // @media, not @keyframes (which has a name)
        continue;
      }
      for (const selector of rule.selectorText.split(',')) {
        const sel = selector.trim();
        // ::highlight() styles only our own named highlight
        if (!sel.startsWith('#custom-chatgpt-audio-player') && !/^::highlight\(chatgpt-ra-(sentence|preview)\)$/.test(sel)) unscoped.push(sel);
      }
    }
  };
  walk(sheet.cssRules);
  assert.deepEqual(unscoped, []);
  assert.equal(app.window.document.getElementById('playback-status'), null, 'no generic global ids');
});

test('the speed menu opens upward when the player is near the bottom of the window', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  await app.loadClip();
  const button = app.$('.speed-button');
  button.getBoundingClientRect = () => ({ top: app.window.innerHeight - 40, bottom: app.window.innerHeight - 10 });
  button.click();
  assert.ok(app.$('.speed-selector').classList.contains('menu-up'));
  button.click(); // close
  button.getBoundingClientRect = () => ({ top: 10, bottom: 40 });
  button.click();
  assert.ok(!app.$('.speed-selector').classList.contains('menu-up'));
});

test('Escape closes the speed menu first, then the player', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  await app.loadClip();
  const button = app.$('.speed-button');
  button.focus();
  app.key(button, 'Enter');
  button.click();
  assert.ok(app.$('.speed-selector').classList.contains('open'));
  app.key(app.window.document.activeElement, 'Escape');
  assert.ok(!app.$('.speed-selector').classList.contains('open'));
  assert.ok(!app.player().classList.contains('hidden'));
  app.key(app.window.document.activeElement, 'Escape');
  assert.ok(app.player().classList.contains('hidden'));
});

test('a streaming clip binds as soon as it plays; seek and download unlock when it completes', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-1', { fromClick: true });
  let duration = 4; // grows while downloading
  const audio = app.addAudio('ra-1');
  Object.defineProperty(audio, 'duration', { configurable: true, get: () => duration });
  audio.dataset.streaming = 'true';
  await app.send('SYNTHESIZE_REQUEST_STREAMING', 'ra-1');

  assert.ok(!app.player().classList.contains('disabled'), 'controls usable while it downloads');
  assert.ok(app.shown('.loading-spinner'), 'still shows it is downloading');
  assert.equal(app.$('.download-button').getAttribute('aria-disabled'), 'true');
  await tick(150); // the poll must not take a partial duration
  assert.notEqual(app.$('.total-time').textContent, '0:04');

  duration = 30;
  delete audio.dataset.streaming;
  audio.dataset.downloadUrl = 'blob:https://chatgpt.com/full';
  await app.send('SYNTHESIZE_REQUEST_COMPLETED', 'ra-1');
  assert.equal(app.$('.total-time').textContent, '0:30');
  assert.ok(!app.shown('.loading-spinner'));
  assert.notEqual(app.$('.download-button').getAttribute('aria-disabled'), 'true');
});

test('RT-77/P2-2: skip (incl. the +10s button) and speed are usable while a fresh clip streams (duration unknown)', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-1', { fromClick: true });
  const audio = app.addAudio('ra-1');
  // A real MediaSource stream: no final duration yet (Infinity until endOfStream),
  // with only part of the clip buffered so far.
  Object.defineProperty(audio, 'duration', { configurable: true, get: () => Infinity });
  Object.defineProperty(audio, 'buffered', {
    configurable: true,
    get: () => ({ length: 1, start: () => 0, end: () => 40 }),
  });
  audio.dataset.streaming = 'true';
  await app.send('SYNTHESIZE_REQUEST_STREAMING', 'ra-1');
  const ui = app.player();
  assert.ok(ui.classList.contains('visible') && !ui.classList.contains('disabled'), 'player is live while streaming');
  // Must not look disabled (no-duration) while streaming — they can act (RT-77).
  assert.ok(!app.$('.skip-backward').classList.contains('no-duration'), 'skip-backward enabled while streaming');
  assert.ok(!app.$('.skip-forward').classList.contains('no-duration'), 'skip-forward enabled while streaming');
  assert.ok(!app.$('.speed-selector').classList.contains('no-duration'), 'speed enabled while streaming');
  // Clicking the +10s BUTTON advances within the buffered range. This is the
  // regression: on 1.7.0 skipForward returned early on a non-finite duration,
  // so the enabled button did nothing (P2-2).
  audio.currentTime = 5;
  app.$('.skip-forward').dispatchEvent(new app.window.MouseEvent('click', { bubbles: true }));
  assert.equal(audio.currentTime, 15, '+10s moves forward within the buffered range while streaming');
  // The back-skip button works too (no duration needed).
  app.$('.skip-backward').dispatchEvent(new app.window.MouseEvent('click', { bubbles: true }));
  assert.equal(audio.currentTime, 5, 'back-skip works while streaming');
});

test('the player folds to mini 1.5s after it is left alone, and unfolds on hover', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  await app.loadClip(); // a mouse open: the open-focus leaves play focused
  const ui = app.player();
  assert.ok(!ui.classList.contains('mini'), 'starts full size');
  await tick(1000);
  assert.ok(!ui.classList.contains('mini'), 'not before 1.5s');
  // Folds even though the open-focus left the play button focused (RT-65: play
  // is excluded, and a mouse open is not keyboard modality)
  await tick(800);
  assert.ok(ui.classList.contains('mini'), 'folded');
  assert.equal(app.$('.skip-backward').closest('.collapsible').inert, true, 'folded controls are out of the tab order');
  assert.equal(app.$('.play-pause-button').closest('[inert]'), null, 'play stays usable');

  ui.dispatchEvent(new app.window.Event('pointerenter'));
  assert.ok(!ui.classList.contains('mini'), 'hover unfolds');
  assert.equal(app.$('.skip-backward').closest('.collapsible').inert, false);
  ui.dispatchEvent(new app.window.Event('pointerleave'));
  await tick(1600);
  assert.ok(ui.classList.contains('mini'), 'folds again after leaving');
});

test('a new clip reopens the player full size, and it stays full while the speed menu is open', async (t) => {
  // (The old title claimed "on an error" but never raised one; the bound-clip
  // error-keeps-full path is now pinned in "when the next reply does not
  // start…". This test isolates two other collapse guards.)
  const app = await loadPlayer();
  t.after(app.close);
  // A playing clip folds to mini when left idle…
  await app.loadClip('ra-1');
  await tick(1700);
  assert.ok(app.player().classList.contains('mini'), 'folded when idle');
  // …and a fresh read-aloud reopens it full size (pins expand() in showPlayerDisabled).
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-2', { fromClick: true });
  assert.ok(!app.player().classList.contains('mini'), 'a new clip opens full size');

  await app.loadClip('ra-2');
  // A real mouse click (detail 1) opens the menu WITHOUT moving focus into the
  // list — otherwise :focus-visible would hold the player open by itself and
  // the .speed-selector.open guard would not be isolated.
  app.$('.speed-button').dispatchEvent(new app.window.MouseEvent('click', { bubbles: true, detail: 1 }));
  assert.equal(app.$('.speed-button').getAttribute('aria-expanded'), 'true', 'menu is open');
  // Opening expands (clearing the pending fold); pointerleave schedules a fresh
  // collapse, which collapseIfIdle must refuse while the menu is open.
  app.player().dispatchEvent(new app.window.Event('pointerleave'));
  await tick(1700);
  assert.ok(!app.player().classList.contains('mini'), 'the open speed menu keeps it full');
});

test('a key press on the folded pill unfolds it so Tab reaches skip-backward, and it stays open for a keyboard user', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  await app.loadClip(); // mouse open; play holds focus
  const ui = app.player();
  await tick(1700);
  assert.ok(ui.classList.contains('mini'), 'folds with play focused when opened by mouse (RT-65)');

  // A key press on the pill (play is focused) unfolds it, so Tab leaves play
  // for the first real control instead of skipping the inert, hidden ones
  app.key(app.$('.play-pause-button'), 'Tab'); // keydown bubbles to the pill
  assert.ok(!ui.classList.contains('mini'), 'a key press unfolds');
  assert.equal(app.$('.skip-backward').closest('.collapsible').inert, false, 'skip-backward is reachable');

  // With a keyboard user on a real control, it must not fold even once idle
  app.$('.skip-backward').focus();
  ui.dispatchEvent(new app.window.Event('pointerleave'));
  await tick(1700);
  assert.ok(!ui.classList.contains('mini'), 'does not fold while a keyboard user is on a control');
});

test('focus-in on the folded play button unfolds for a keyboard user, but not for a mouse open', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  await app.loadClip();
  const ui = app.player();
  await tick(1700);
  assert.ok(ui.classList.contains('mini'), 'folded');

  // A keyboard user tabs onto the folded pill: focus lands on play and grows it
  app.$('.play-pause-button').blur();
  keyboardMode(app);
  app.$('.play-pause-button').focus();
  assert.ok(!ui.classList.contains('mini'), 'keyboard focus-in on play unfolds');
});

test('a keyboard user idle on the play button still folds (play stays visible)', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  await app.loadClip();
  const ui = app.player();
  await tick(1700);
  app.$('.play-pause-button').blur();
  keyboardMode(app); // a keyboard user
  app.$('.play-pause-button').focus(); // unfolds
  assert.ok(!ui.classList.contains('mini'), 'unfolds on arrival');
  // Idle on play: play is excluded from the "keyboard user on a control" guard,
  // so the pill folds (play is still visible in the mini pill) (RT-65)
  ui.dispatchEvent(new app.window.Event('pointerleave'));
  await tick(1700);
  assert.ok(ui.classList.contains('mini'), 'folds with only play focused');
});

test('RT-76: a cancelled pointer gesture (pointercancel) clears the drag flag so the pill can fold again', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  await app.loadClip();
  const ui = app.player();
  // The user presses on the pill (a potential drag), then the gesture is
  // cancelled by the browser (touch interrupted): only pointercancel fires,
  // never pointerup.
  ui.dispatchEvent(new app.window.MouseEvent('pointerdown', { bubbles: true }));
  app.window.dispatchEvent(new app.window.Event('pointercancel'));
  ui.dispatchEvent(new app.window.Event('pointerleave')); // schedule a fold
  await tick(1700);
  assert.ok(ui.classList.contains('mini'), 'the pill folds after the gesture is cancelled (flag not stuck)');
});

test('RT-76: folding with a mouse-focused control returns focus to play instead of losing it', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  await app.loadClip();
  const ui = app.player();
  await tick(150); // let the open-focus settle on play first
  // A mouse user (pointer modality) then leaves focus on a collapsible control
  app.window.document.dispatchEvent(new app.window.MouseEvent('pointerdown', { bubbles: true }));
  const follow = app.$('.follow-button');
  follow.focus();
  assert.equal(app.window.document.activeElement, follow, 'focus starts on a collapsible control');
  ui.dispatchEvent(new app.window.Event('pointerleave'));
  await tick(1700);
  assert.ok(ui.classList.contains('mini'), 'the pill folds (mouse modality, not keyboard-on-control)');
  assert.equal(
    app.window.document.activeElement,
    app.$('.play-pause-button'),
    'focus moved to the play button before the control went inert, not lost',
  );
});

test('RT-76: a replay is not spuriously paused at its start; a pause during load is still honoured', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  // A replay the user did not pause: the element is already playing when it
  // binds, and bindCompletedAudio must not pause it (no brief pause at start).
  const audio = await app.loadClip('ra-1');
  assert.equal(audio.paused, false, 'a replay plays through without a spurious pause');

  // A fresh clip the user pauses while it loads: the pause is honoured on bind.
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-2', { fromClick: true });
  assert.equal(await app.command('play-pause'), true, 'the loading clip claims the pause');
  const audio2 = app.addAudio('ra-2');
  await app.send('SYNTHESIZE_REQUEST_COMPLETED', 'ra-2');
  assert.equal(audio2.paused, true, 'the explicit pause is applied when the clip binds');
});

test('a pending open-focus cannot act after the player closes', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const trigger = app.window.document.createElement('button');
  app.window.document.body.appendChild(trigger);
  trigger.focus();
  keyboardMode(app);
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-1', { fromClick: true });
  app.$('.close-button').click(); // close before the 100ms open-focus fires
  await tick(200);
  assert.ok(!app.player().contains(app.window.document.activeElement), 'play was not focused after close');
});

test('a dragged pill is re-clamped into the viewport when the window shrinks', async (t) => {
  const app = await loadPlayer({ geometry: '{"left":600,"top":40}' });
  t.after(app.close);
  const ui = app.player();
  // jsdom has no layout: give the pill a concrete size for the clamp maths
  ui.getBoundingClientRect = () => ({ width: 300, height: 50, left: parseFloat(ui.style.left) || 0, top: parseFloat(ui.style.top) || 0 });
  assert.ok(ui.classList.contains('positioned'), 'the saved drag made it positioned');
  await app.loadClip(); // only an open player is re-clamped on resize
  app.window.innerWidth = 400;
  app.window.dispatchEvent(new app.window.Event('resize'));
  assert.equal(ui.style.left, '100px', 'left re-clamped to innerWidth - width (400 - 300)');
  // Growing the window back restores where the user put it, not the shrunk spot
  app.window.innerWidth = 1024;
  app.window.dispatchEvent(new app.window.Event('resize'));
  assert.equal(ui.style.left, '600px', 'the saved position is restored when the window grows back');
});

test('a window resize during a drag keeps the drag position (no stutter)', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  await app.loadClip();
  const ui = app.player();
  const header = app.$('.player-container');
  ui.getBoundingClientRect = () => ({ width: 300, height: 50, left: parseFloat(ui.style.left) || 0, top: parseFloat(ui.style.top) || 0 });
  header.dispatchEvent(new app.window.MouseEvent('pointerdown', { bubbles: true, clientX: 100, clientY: 20 }));
  app.window.document.dispatchEvent(new app.window.MouseEvent('pointermove', { clientX: 400, clientY: 20 }));
  assert.ok(ui.classList.contains('dragging'), 'a drag is in progress');
  const draggedLeft = ui.style.left;
  assert.equal(draggedLeft, '300px', 'the drag moved it');
  app.window.innerWidth = 350; // a resize firing mid-drag must not re-clamp
  app.window.dispatchEvent(new app.window.Event('resize'));
  assert.equal(ui.style.left, draggedLeft, 'the drag position is kept, not clamped under the pointer');
});

test('P2-3: a cancelled drag (pointercancel) ends it and removes the move listener', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  await app.loadClip();
  const ui = app.player();
  const header = app.$('.player-container');
  ui.getBoundingClientRect = () => ({ width: 300, height: 50, left: parseFloat(ui.style.left) || 0, top: parseFloat(ui.style.top) || 0 });
  header.dispatchEvent(new app.window.MouseEvent('pointerdown', { bubbles: true, clientX: 100, clientY: 20 }));
  app.window.document.dispatchEvent(new app.window.MouseEvent('pointermove', { clientX: 400, clientY: 20 }));
  assert.equal(ui.style.left, '300px', 'the drag is moving the pill');
  // The gesture is cancelled: only pointercancel fires, never pointerup.
  app.window.document.dispatchEvent(new app.window.Event('pointercancel'));
  assert.ok(!ui.classList.contains('dragging'), 'pointercancel ends the drag');
  // A later move must not keep dragging it (the move listener was removed).
  app.window.document.dispatchEvent(new app.window.MouseEvent('pointermove', { clientX: 500, clientY: 20 }));
  assert.equal(ui.style.left, '300px', 'no further movement after the cancel');
});

test('a lone modifier key does not pop the folded pill open', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  await app.loadClip();
  const ui = app.player();
  await tick(1700);
  assert.ok(ui.classList.contains('mini'), 'folded');
  const play = app.$('.play-pause-button');
  app.key(play, 'Alt'); // our seek-preview key
  assert.ok(ui.classList.contains('mini'), 'Alt does not unfold');
  app.key(play, 'Shift');
  assert.ok(ui.classList.contains('mini'), 'Shift does not unfold');
  play.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'c', metaKey: true, bubbles: true }));
  assert.ok(ui.classList.contains('mini'), 'Cmd+C does not unfold');
  app.key(play, 'Tab'); // a real navigation key does
  assert.ok(!ui.classList.contains('mini'), 'Tab unfolds');
});

test('the forced-colors rules come after the base styles so they win', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const css = [...app.window.document.querySelectorAll('style')]
    .map((s) => s.textContent)
    .find((c) => c.includes('forced-colors: active'));
  const forcedStart = css.indexOf('@media (forced-colors: active)');
  const firstFollowOn = css.indexOf("follow-button[aria-pressed='true']");
  assert.ok(firstFollowOn >= 0 && forcedStart >= 0, 'both rules exist');
  assert.ok(firstFollowOn < forcedStart, 'the base Follow-on rule precedes the forced-colors block');
});

test('the Back to reading line neither widens the pill nor takes clicks outside the visible chip', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const css = [...app.window.document.querySelectorAll('style')].map((s) => s.textContent).join('\n');
  // Rule bodies by selector (layout itself needs a real browser: verified in headless Chrome)
  const rule = (selector) => css.match(new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`))?.[1] ?? '';
  const line = rule('#custom-chatgpt-audio-player .back-to-reading');
  assert.match(line, /contain:\s*inline-size/, 'the full-width line adds no intrinsic width');
  assert.match(line, /pointer-events:\s*none/, 'the blank part of the line is not a click or drag target');
  assert.match(rule('#custom-chatgpt-audio-player .back-to-reading-pill'), /pointer-events:\s*auto/, 'the visible chip is clickable');
  assert.match(rule('#custom-chatgpt-audio-player .back-to-reading:focus-visible .back-to-reading-pill'), /outline:\s*2px/, 'focus ring on the chip');
});

test('a mouse close of a keyboard-opened clip restores focus without scrolling', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const trigger = app.window.document.createElement('button');
  app.window.document.body.appendChild(trigger);
  trigger.focus();
  keyboardMode(app); // a keyboard open records a return target
  await app.loadClip();
  await tick(150);
  let preventScroll;
  trigger.focus = (opts) => (preventScroll = opts?.preventScroll);
  app.window.document.dispatchEvent(new app.window.MouseEvent('pointerdown', { bubbles: true })); // the user reaches for the mouse
  app.$('.close-button').click();
  assert.equal(preventScroll, true, 'a pointer close hands focus back quietly');
});

test("ChatGPT's own Stop restores focus quietly (no scroll)", async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const trigger = app.window.document.createElement('button');
  app.window.document.body.appendChild(trigger);
  trigger.focus();
  keyboardMode(app);
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-1', { fromClick: true });
  await tick(150); // the open-focus records trigger as the return target
  let preventScroll;
  trigger.focus = (opts) => (preventScroll = opts?.preventScroll);
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-1', { aborted: true }); // ChatGPT Stop
  assert.equal(preventScroll, true, 'an aborted stop is an automatic close');
});

test('the speed-selector ring is armed only by keyboard input (no ring for a mouse pick)', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  await app.loadClip();
  // A mouse pick: pointer modality, then focus returns to the speed button
  app.window.document.dispatchEvent(new app.window.MouseEvent('pointerdown', { bubbles: true }));
  app.$('.speed-button').dispatchEvent(new app.window.MouseEvent('click', { bubbles: true, detail: 1 }));
  app.$('.speed-option').dispatchEvent(new app.window.MouseEvent('click', { bubbles: true, detail: 1 }));
  assert.equal(app.window.document.activeElement, app.$('.speed-button'), 'a mouse pick returns focus to the button');
  assert.ok(!app.player().classList.contains('ra-keyboard'), 'the ring is not armed for a mouse user');
  // A keyboard key arms it (so :focus-within shows the ring)
  app.window.document.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  assert.ok(app.player().classList.contains('ra-keyboard'), 'keyboard input arms the ring');
});

test('the player declares the language its text is actually in', async (t) => {
  // Strings come back localized (French here), so the lang attribute must
  // match them — not stay the page's language — for screen readers (RT-92).
  // lang comes from the langTag string, so it tracks the strings actually shown.
  const fr = { pPlay: 'Lire', pAutoplay: 'Lecture auto', langTag: 'fr' };
  const app = await loadPlayer({ uiLanguage: 'fr', getMessage: (k) => fr[k] ?? '' });
  t.after(app.close);
  assert.equal(app.player().getAttribute('lang'), 'fr');
  assert.equal(app.$('.play-pause-button').getAttribute('aria-label'), 'Lire', 'content is French');
});

test('RT-92: an unsupported UI language falls back to English strings with lang="en"', async (t) => {
  // getMessage returns '' for every key (no catalogue for this UI language):
  // the strings and langTag both fall back to English.
  const app = await loadPlayer({ uiLanguage: 'xx', getMessage: () => '' });
  t.after(app.close);
  assert.equal(app.player().getAttribute('lang'), 'en', 'lang falls back to English');
  assert.equal(app.$('.play-pause-button').getAttribute('aria-label'), 'Play', 'English strings');
});

test('RT-92: direction follows langTag, even when @@bidi_dir disagrees', async (t) => {
  // dir is derived from the tag of the strings actually shown (langTag = ar),
  // not @@bidi_dir — which tracks the raw UI language and here wrongly says ltr.
  const ar = { pPlay: 'تشغيل', langTag: 'ar', '@@bidi_dir': 'ltr' };
  const app = await loadPlayer({ uiLanguage: 'en', getMessage: (k) => ar[k] ?? '' });
  t.after(app.close);
  assert.equal(app.player().getAttribute('lang'), 'ar');
  assert.equal(app.player().getAttribute('dir'), 'rtl', 'rtl from the ar langTag');
});

test('RT-92: an LTR locale (and the English fallback) set dir="ltr"', async (t) => {
  const app = await loadPlayer({ getMessage: () => '' });
  t.after(app.close);
  assert.equal(app.player().getAttribute('lang'), 'en');
  assert.equal(app.player().getAttribute('dir'), 'ltr');
});

test('the volume popover flips below the button when there is no room above', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  await app.loadClip();
  const btn = app.$('.volume-button');
  const container = app.$('.volume-container');
  btn.getBoundingClientRect = () => ({ top: 20, bottom: 50 }); // near the top: no room above
  container.dispatchEvent(new app.window.Event('pointerenter'));
  assert.ok(container.classList.contains('popover-down'), 'flips below near the top');
  btn.getBoundingClientRect = () => ({ top: 400, bottom: 430 }); // plenty of room above
  container.dispatchEvent(new app.window.Event('pointerenter'));
  assert.ok(!container.classList.contains('popover-down'), 'stays above with room');
});

test('the controls group is a well-formed div, not a nested <main> landmark', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  // RT-77: a widget must not inject a second <main> landmark into the page
  assert.equal(app.player().querySelector('main'), null, 'no nested main landmark');
  const group = app.$('.main-controls');
  assert.equal(group.tagName, 'DIV');
  assert.equal(group.getAttribute('role'), 'group');
  // It must close around only the skip buttons; a mismatched tag would let it
  // swallow the following controls
  assert.equal(group.querySelector('.progress-container'), null, 'does not contain the progress bar');
  assert.equal(group.querySelector('.close-button'), null, 'does not contain later controls');
});

test('the initial speed label reads 1x, not 1.0x', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  assert.equal(app.$('.speed-text').textContent, '1x');
  const label = app.$('.speed-button').getAttribute('aria-label');
  assert.match(label, /\b1x\b/);
  assert.doesNotMatch(label, /1\.0x/);
});

test('the progress ring follows playback', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const audio = await app.loadClip('ra-1', { duration: 100 });
  audio.currentTime = 25;
  await tick(150);
  const offset = parseFloat(app.$('.ring-fill').style.strokeDashoffset);
  assert.ok(Math.abs(offset - 2 * Math.PI * 20 * 0.75) < 0.5, String(offset));
});

test('no player class collides with a Tailwind utility ChatGPT uses (e.g. ring draws a box)', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  // Tailwind utilities that paint or hide when matched as bare class names
  const utilities = ['ring', 'border', 'shadow', 'outline', 'block', 'inline', 'flex', 'grid', 'container', 'truncate', 'rounded', 'invisible', 'static', 'fixed', 'absolute', 'relative', 'sticky', 'italic', 'underline', 'uppercase', 'transform', 'filter', 'blur', 'contents', 'table'];
  const used = new Set([...app.player().querySelectorAll('[class]'), app.player()].flatMap((el) => [...el.classList]));
  assert.deepEqual(utilities.filter((name) => used.has(name)), []);
});

test('±10s skips land at the start of a phrase, never mid-word', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const audio = await app.loadClip('ra-1', { duration: 60 });
  await app.send('PAUSES', 'ra-1', { pauses: [[18.2, 18.6], [41.5, 42.3]] });
  audio.currentTime = 30;
  await app.command('rewind');
  assert.ok(Math.abs(audio.currentTime - 18.55) < 0.01, `back to the phrase start: ${audio.currentTime}`);
  audio.currentTime = 30;
  await app.command('forward');
  assert.ok(Math.abs(audio.currentTime - 42.25) < 0.01, `forward to the phrase start: ${audio.currentTime}`);
  audio.currentTime = 0;
  await app.command('forward'); // no pause near 10s: exactly 10 seconds
  assert.equal(audio.currentTime, 10);
});

test('pause data that is not a list of numbers is ignored', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const audio = await app.loadClip('ra-1', { duration: 60 });
  await app.send('PAUSES', 'ra-1', { pauses: 'not a list' });
  await app.send('PAUSES', 'ra-other', { pauses: [[18.2, 18.6]] }); // another clip's
  audio.currentTime = 30;
  await app.command('rewind');
  assert.equal(audio.currentTime, 20);
});

// A reply with a Read aloud button after it, as on ChatGPT
function addReply(app, html) {
  const doc = app.window.document;
  const turn = doc.createElement('div');
  turn.innerHTML = `<div data-dil-message-id="m1">${html}</div><button aria-label="Read aloud">Read aloud</button>`;
  doc.body.insertBefore(turn, app.player());
  const holder = turn.firstElementChild;
  const button = turn.querySelector('button');
  // jsdom has no caret or highlight APIs: point at a text node, record highlights
  app.window.Highlight = class { constructor(range) { this.range = range; } };
  app.window.CSS = { highlights: new Map() };
  const at = (node, offset) => { doc.caretRangeFromPoint = () => { const r = doc.createRange(); r.setStart(node, offset); return r; }; };
  return { holder, button, at };
}

const altClick = (app, el) => el.dispatchEvent(new app.window.MouseEvent('click', { bubbles: true, cancelable: true, altKey: true }));

test('Alt+click a sentence in the reply being read plays from that sentence', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { holder, button, at } = addReply(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  button.click();
  const audio = await app.loadClip('ra-1', { duration: 4 });
  await app.send('PAUSES', 'ra-1', { pauses: [[1.9, 2.3]] });
  const text = holder.querySelector('p').firstChild;
  at(text, text.data.indexOf('spread'));
  const event = new app.window.MouseEvent('click', { bubbles: true, cancelable: true, altKey: true });
  holder.querySelector('p').dispatchEvent(event);
  assert.ok(Math.abs(audio.currentTime - 2.25) < 0.01, `second sentence starts after the pause: ${audio.currentTime}`);
  assert.ok(event.defaultPrevented, 'Alt+click is ours (no link download)');
  assert.equal(app.window.CSS.highlights.get('chatgpt-ra-sentence').range.toString(), 'It spread west much later.');

  at(text, 3);
  altClick(app, holder.querySelector('p'));
  assert.equal(audio.currentTime, 0, 'first sentence plays from the start');
});

test('a plain click in the reply does not seek', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { holder, button, at } = addReply(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  button.click();
  const audio = await app.loadClip('ra-1', { duration: 4 });
  await app.send('PAUSES', 'ra-1', { pauses: [[1.9, 2.3]] });
  audio.currentTime = 1;
  at(holder.querySelector('p').firstChild, 40);
  holder.querySelector('p').click();
  assert.equal(audio.currentTime, 1);
});

// timeSentences / speechWeight are module-scope helpers; the script is eval'd
// in global (non-module) scope, so they are reachable on window for unit tests.
function sentenceSplitter(app) {
  return (text) => {
    // A duration that keeps the speaking rate inside the seek band, so the map
    // is built rather than refused: timeSentences only splits when it builds.
    const duration = 0.08 * app.window.speechWeight(text);
    const sentences = app.window.timeSentences(text, duration, []);
    // timeSentences returns a jsdom-realm array; copy into this realm so
    // deepEqual compares by contents, not cross-realm prototype.
    return sentences && Array.from(sentences, (s) => text.slice(s.start, s.end).trim());
  };
}

test('RT-78 sentence splitting (English): titles, decimals, versions, ellipses, emoji and lists match how it is read', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const split = sentenceSplitter(app);
  assert.deepEqual(
    split('Ask Mr. Smith and Dr. Lee. They know.'),
    ['Ask Mr. Smith and Dr. Lee.', 'They know.'],
    'a title keeps its name in the same sentence',
  );
  // The title merge is Title-case and left-bounded, so look-alikes stay split:
  assert.deepEqual(
    split('It took 300 ms. The next step waits here.'),
    ['It took 300 ms.', 'The next step waits here.'],
    'a lower-case unit (ms) is not the title Ms: stays split',
  );
  assert.deepEqual(
    split('She was born March 1st. The party is on Friday.'),
    ['She was born March 1st.', 'The party is on Friday.'],
    'an ordinal (1st) is not the title St: stays split',
  );
  assert.deepEqual(
    split('That is King Jr. He led the long march home.'),
    ['That is King Jr.', 'He led the long march home.'],
    'Jr. usually ends a sentence: left out of the merge list, stays split',
  );
  assert.deepEqual(
    split('Pi is about 3.14 here. Good enough.'),
    ['Pi is about 3.14 here.', 'Good enough.'],
    'a decimal is not a sentence boundary',
  );
  assert.deepEqual(
    split('We shipped version 1.7.0 today. It is stable.'),
    ['We shipped version 1.7.0 today.', 'It is stable.'],
    'a version number is not a sentence boundary',
  );
  assert.deepEqual(
    split('Well... i am not sure. Maybe later.'),
    ['Well... i am not sure.', 'Maybe later.'],
    'an ellipsis trailing into a lower-case word is not a boundary',
  );
  assert.deepEqual(
    split('Use the search API, e.g. the fast one. It helps a lot.'),
    ['Use the search API, e.g. the fast one.', 'It helps a lot.'],
    'e.g. stays inside its own clause (segmenter), splitting at the real end',
  );
  assert.deepEqual(
    split('That is, i.e. the second one. Done now please.'),
    ['That is, i.e. the second one.', 'Done now please.'],
    'i.e. stays inside its own clause',
  );
  assert.deepEqual(
    split('Add milk, sugar, etc. Then stir it well.'),
    ['Add milk, sugar, etc.', 'Then stir it well.'],
    'etc. still ends its sentence when a new one follows (not over-merged)',
  );
  assert.deepEqual(
    split('Cats vs. dogs is a classic debate. Pick one now.'),
    ['Cats vs. dogs is a classic debate.', 'Pick one now.'],
    'vs. stays inside its clause',
  );
  assert.deepEqual(
    split('I love it 😍 really. Try it 🚀 right now.'),
    ['I love it 😍 really.', 'Try it 🚀 right now.'],
    'emoji do not corrupt the sentence offsets',
  );
  assert.deepEqual(
    split('First do this\nThen do that\nAnd finally this step'),
    ['First do this', 'Then do that', 'And finally this step'],
    'list items without terminal punctuation are separate sentences (block split)',
  );
});

test('RT-78 sentence splitting is language-aware for a non-Latin script (Japanese)', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const text = '猫が好きです。犬も好きです。';
  const duration = 0.08 * app.window.speechWeight(text);
  const sentences = Array.from(app.window.timeSentences(text, duration, []), (s) => text.slice(s.start, s.end));
  assert.deepEqual(sentences, ['猫が好きです。', '犬も好きです。'], 'splits on 。 with no false merge');
});

test('no text seeking for replies read too differently from their text (code, tables, math) or with a mismatched length', async () => {
  for (const [html, duration] of [
    // (durations that fit the text, so only the exclusion can turn it off)
    ['<p>Here is code. It runs fast.</p><pre>x = 1</pre>', 3],
    ['<p>A table follows. It has rows.</p><table><tr><td>a</td></tr></table>', 3],
    ['<p>The formula is short. It is <span class="katex">x = 1</span> here.</p>', 3],
    ['<p>Tea began in ancient China. It spread west much later.</p>', 60], // 60 s for two short sentences: not this text
  ]) {
    const app = await loadPlayer();
    const { holder, button, at } = addReply(app, html);
    button.click();
    const audio = await app.loadClip('ra-1', { duration });
    await app.send('PAUSES', 'ra-1', { pauses: [[1.9, 2.3]] });
    audio.currentTime = 1;
    const text = holder.querySelector('p').firstChild;
    at(text, text.data.length - 3);
    altClick(app, holder.querySelector('p'));
    assert.equal(audio.currentTime, 1, html);
    app.close();
  }
});

test('Alt+click outside the reply being read does nothing', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { button } = addReply(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  const other = addReply(app, '<p>Another reply entirely. With two sentences.</p>');
  button.click();
  const audio = await app.loadClip('ra-1', { duration: 4 });
  await app.send('PAUSES', 'ra-1', { pauses: [[1.9, 2.3]] });
  audio.currentTime = 1;
  other.at(other.holder.querySelector('p').firstChild, 30);
  altClick(app, other.holder.querySelector('p'));
  assert.equal(audio.currentTime, 1);
});

// A clip bound while it streams in (the interceptor marks the element)
async function streamClip(app, requestId = 'ra-1', { duration } = {}) {
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', requestId, { fromClick: true });
  const audio = app.addAudio(requestId, duration ? { duration } : undefined);
  audio.dataset.streaming = 'true';
  await app.send('SYNTHESIZE_REQUEST_STREAMING', requestId);
  return audio;
}

// What the element reports as buffered: one range, as a sequence-mode
// MediaSource stream has
const setBuffered = (audio, end, start = 0) =>
  Object.defineProperty(audio, 'buffered', {
    configurable: true,
    get: () => ({ length: end > start ? 1 : 0, start: () => start, end: () => end }),
  });
// Wait for a condition (the player polls every 100 ms), with a hard cap so a
// stuck test fails instead of hanging
const until = async (cond, what, timeout = 3000) => {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeout) assert.fail(`timed out waiting for: ${what}`);
    await tick(10);
  }
};
const fire = (app, audio, type) => audio.dispatchEvent(new app.window.Event(type));
const cancels = (app) => app.posted.filter((m) => m.type === 'CANCEL_PLAYBACK').map((m) => m.requestId);
// A clock the test can jump forward (the player's waits read Date.now)
const jumpableClock = (app) => {
  let ahead = 0;
  app.window.Date.now = () => Date.now() + ahead;
  return { advance: (ms) => { ahead += ms; } };
};
const CUT_SHORT = /rest of the audio/;

test('a download that fails while the clip streams closes quietly (Stop), or says so at once when nothing is left to play', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  await streamClip(app);
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-1', { aborted: true });
  assert.ok(app.player().classList.contains('hidden'), 'Stop: closed');
  assert.ok(!app.shown('.error-message'), 'Stop: no error');

  // The interceptor removed the element (nothing was playable): the error shows now
  await streamClip(app, 'ra-2');
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-2', { error: 'Audio download interrupted', reason: 'error', buffered: false });
  assert.ok(app.shown('.error-message'), 'network: the error shows');
  assert.equal(await app.command('rewind'), 'no reply', 'no longer claims a clip');
});

test('RT-96: after a broken download the buffered audio plays out, then the error shows (no "ended", no Download)', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { buttons, clicked } = addReplies(app);
  app.$('.continuous-button').click(); // Autoplay on: a finished clip would start the next reply
  buttons[0].click();
  const audio = await streamClip(app);
  setBuffered(audio, 40);
  audio.currentTime = 10;
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-1', { reason: 'error', buffered: true });
  await tick(250); // a few polls
  assert.ok(!app.shown('.error-message'), 'no error while buffered audio remains');
  assert.equal(audio.paused, false, 'still playing');
  assert.ok(app.player().classList.contains('visible') && !app.player().classList.contains('disabled'));
  assert.equal(await app.command('rewind'), true, 'controls still act on the clip');
  assert.equal(app.$('.download-button').getAttribute('aria-disabled'), 'true', 'the partial clip is not offered for download');
  assert.deepEqual(cancels(app), []);

  audio.currentTime = 40; // played to the end of what arrived
  await until(() => app.shown('.error-message'), 'the error after the buffer played out');
  assert.match(app.$('.error-text').textContent, CUT_SHORT);
  assert.deepEqual(cancels(app), ['ra-1'], 'the interceptor is told to remove the element');
  assert.equal(await app.command('rewind'), 'no reply', 'no longer claims a clip');
  await tick(1200); // past the ended chain's delays
  assert.deepEqual(clicked, ['1'], 'Autoplay did not advance as if the reply had been read to its end');
  assert.ok(app.shown('.error-message'), 'and the error is still up');
});

test('RT-96: even if the element reports "ended", a cut-short clip shows the error and Autoplay does not advance', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { buttons, clicked } = addReplies(app);
  app.$('.continuous-button').click();
  buttons[0].click();
  const audio = await streamClip(app);
  setBuffered(audio, 40);
  audio.currentTime = 10;
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-1', { reason: 'error', buffered: true });
  await end(app, audio);
  assert.ok(app.shown('.error-message'));
  assert.match(app.$('.error-text').textContent, CUT_SHORT);
  await tick(1200);
  assert.deepEqual(clicked, ['1'], 'the next reply was not started');
});

test('RT-96: paused audio stays paused with its buffer; the error waits until it has played out', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const audio = await streamClip(app);
  setBuffered(audio, 40);
  audio.currentTime = 10;
  audio.pause();
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-1', { reason: 'error', buffered: true });
  await tick(300);
  assert.ok(!app.shown('.error-message'), 'pausing with audio left is not an error');
  assert.equal(audio.paused, true);
  await app.command('play-pause');
  assert.equal(audio.paused, false, 'it can be resumed');
  audio.currentTime = 39.98;
  await until(() => app.shown('.error-message'), 'the error once it ran out');
});

test('RT-96: a seek inside the buffer keeps playing; a playhead outside it shows the error', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const audio = await streamClip(app);
  setBuffered(audio, 40);
  audio.currentTime = 30;
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-1', { reason: 'error', buffered: true });
  await app.command('rewind'); // back to 20
  await tick(250);
  assert.equal(audio.currentTime, 20);
  assert.ok(!app.shown('.error-message'));
  await app.command('forward'); // 30
  await app.command('forward'); // clamped inside the buffer (40 - 0.25)
  await tick(250);
  assert.ok(audio.currentTime < 40 && !app.shown('.error-message'), 'a skip lands inside what is buffered');
  audio.currentTime = 55; // somewhere no audio will ever arrive
  await until(() => app.shown('.error-message'), 'the error for a position with no audio');
  assert.match(app.$('.error-text').textContent, CUT_SHORT);
});

test('RT-129: after a broken download, a rewind into audio that is not buffered right now is not the end', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const audio = await streamClip(app);
  setBuffered(audio, 900, 300); // a long clip: the start was freed, and more than this arrived
  audio.currentTime = 400;
  audio.dataset.arrived = '1200';
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-1', { reason: 'error', buffered: true });
  assert.match(app.player().textContent, /20:00/, 'the total is what arrived, not what is buffered');
  audio.currentTime = 0;
  fire(app, audio, 'waiting');
  await tick(250);
  assert.ok(!app.shown('.error-message'), 'the interceptor is putting it back');
  setBuffered(audio, 600);
  await tick(150);
  assert.ok(!app.shown('.error-message'));
  setBuffered(audio, 1200, 700);
  audio.currentTime = 1200;
  await until(() => app.shown('.error-message'), 'the error at the end of what arrived');
});

test('RT-96: starved at the end of the buffer (the browser fires "waiting") shows the error without waiting for the poll', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const audio = await streamClip(app);
  setBuffered(audio, 40);
  audio.currentTime = 39.7; // the decoder stopped a little short of the buffered end
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-1', { reason: 'offline', buffered: true });
  assert.ok(!app.shown('.error-message'));
  fire(app, audio, 'waiting');
  assert.ok(app.shown('.error-message'), 'shown at once');
  assert.match(app.$('.error-text').textContent, /offline/i, 'with the offline copy');
});

test('RT-96: Close, a new read-aloud and a media error all behave while the buffer plays out', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  // Close
  let audio = await streamClip(app);
  setBuffered(audio, 40);
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-1', { reason: 'error', buffered: true });
  app.$('.close-button').click();
  assert.deepEqual(cancels(app), ['ra-1']);
  assert.ok(app.player().classList.contains('hidden'));
  await tick(250);
  assert.ok(!app.shown('.error-message'), 'closing is not an error');

  // A new read-aloud takes over: the old clip's pending error never shows
  audio = await streamClip(app, 'ra-2');
  setBuffered(audio, 40);
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-2', { reason: 'error', buffered: true });
  const next = await streamClip(app, 'ra-3'); // nothing buffered yet on the new clip
  await tick(300);
  assert.ok(!app.shown('.error-message'), 'the new clip does not inherit the old failure');
  assert.equal(await app.command('rewind'), true);

  // A late FAILED for the replaced clip is ignored
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-2', { reason: 'error', buffered: true });
  await tick(250);
  assert.ok(!app.shown('.error-message'));

  // A media error while playing out: there is no full clip to fall back to
  setBuffered(next, 40);
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-3', { reason: 'error', buffered: true });
  failWith(next);
  await tick();
  assert.ok(app.shown('.error-message'));
  assert.match(app.$('.error-text').textContent, CUT_SHORT);
});

test('RT-96: a chat switch while the buffer plays out neither stops it nor shows the error early', async (t) => {
  const app = await loadPlayer({ url: 'https://chatgpt.com/c/one' });
  t.after(app.close);
  const audio = await streamClip(app);
  setBuffered(audio, 40);
  audio.currentTime = 5;
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-1', { reason: 'error', buffered: true });
  app.window.history.pushState({}, '', '/c/two');
  await tick(300);
  assert.equal(audio.paused, false, 'audio keeps playing across the switch');
  assert.ok(!app.shown('.error-message'));
  assert.deepEqual(cancels(app), []);
  audio.currentTime = 40;
  await until(() => app.shown('.error-message'), 'the error after it played out');
});

test('closing a clip that is still streaming tells the interceptor to stop it', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  await streamClip(app);
  app.$('.close-button').click();
  assert.deepEqual(app.posted.filter((m) => m.type === 'CANCEL_PLAYBACK').map((m) => m.requestId), ['ra-1']);
});

test('a short clip that finished before it started streaming downloads the full clip', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-1', { fromClick: true });
  const audio = app.addAudio('ra-1', { src: 'blob:https://chatgpt.com/mediasource' });
  audio.dataset.downloadUrl = 'blob:https://chatgpt.com/full';
  await app.send('SYNTHESIZE_REQUEST_COMPLETED', 'ra-1');
  const hrefs = [];
  app.window.HTMLAnchorElement.prototype.click = function () { hrefs.push(this.href); };
  app.$('.download-button').click();
  assert.deepEqual(hrefs, ['blob:https://chatgpt.com/full']);
});

test('text seeking never jumps to the very end, and Alt+drag selection is not a seek', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  // The last sentence's pause sits right at the end of the clip
  const { holder, button, at } = addReply(app, '<p>One two three four five six seven eight nine. End.</p>');
  button.click();
  const audio = await app.loadClip('ra-1', { duration: 2.5 });
  await app.send('PAUSES', 'ra-1', { pauses: [[2.2, 2.48]] });
  const text = holder.querySelector('p').firstChild;
  at(text, text.data.length - 2);
  altClick(app, holder.querySelector('p'));
  assert.ok(audio.currentTime <= 2.0, `kept 0.5 s from the end: ${audio.currentTime}`);

  audio.currentTime = 0.3;
  const sel = app.window.getSelection();
  sel.selectAllChildren(holder.querySelector('p'));
  altClick(app, holder.querySelector('p'));
  assert.equal(audio.currentTime, 0.3);
});

test('each sentence gets its own pause, even with a comma pause nearby (seen live)', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { holder, button, at } = addReply(app, '<p>Alpha beta gamma delta epsilon. Zeta eta theta, iota kappa lambda. Omicron pi rho sigma tau.</p>');
  button.click();
  const audio = await app.loadClip('ra-1', { duration: 9 });
  // sentence pauses end at 3.2 and 6.1; a comma pause ends at 4.6
  await app.send('PAUSES', 'ra-1', { pauses: [[2.4, 3.2], [4.3, 4.6], [5.3, 6.1]] });
  const text = holder.querySelector('p').firstChild;
  at(text, text.data.indexOf('Zeta'));
  altClick(app, holder.querySelector('p'));
  assert.ok(Math.abs(audio.currentTime - 3.15) < 0.01, `second sentence: ${audio.currentTime}`);
  at(text, text.data.indexOf('Omicron'));
  altClick(app, holder.querySelector('p'));
  assert.ok(Math.abs(audio.currentTime - 6.05) < 0.01, `third sentence: ${audio.currentTime}`);
});

test('the pace of the text decides between pauses, not only their length', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { holder, button, at } = addReply(app, '<p>Alpha beta gamma delta. Epsilon zeta eta theta.</p>');
  button.click();
  const audio = await app.loadClip('ra-1', { duration: 4 });
  // the boundary is expected near 2 s: its pause ends there; a longer pause ends at 3.3
  await app.send('PAUSES', 'ra-1', { pauses: [[1.7, 2.05], [2.3, 3.3]] });
  const text = holder.querySelector('p').firstChild;
  at(text, text.data.indexOf('Epsilon'));
  altClick(app, holder.querySelector('p'));
  assert.ok(Math.abs(audio.currentTime - 2.0) < 0.01, `${audio.currentTime}`);
});

test('Follow along is on by default, and turning it off stops the highlight and Alt+click', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { holder, button, at } = addReply(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  button.click();
  const audio = await app.loadClip('ra-1', { duration: 4 });
  await app.send('PAUSES', 'ra-1', { pauses: [[1.9, 2.3]] });
  const toggle = app.$('.follow-button');
  assert.equal(toggle.getAttribute('aria-pressed'), 'true', 'on by default');
  const text = holder.querySelector('p').firstChild;
  at(text, text.data.indexOf('spread'));

  // The poll paints the sentence being read, so there is a highlight to remove
  await tick(150);
  assert.equal(app.window.CSS.highlights.size, 1, 'a sentence is highlighted while on');

  toggle.click();
  assert.equal(toggle.getAttribute('aria-pressed'), 'false');
  assert.equal(app.window.CSS.highlights.size, 0, 'highlight removed');
  audio.currentTime = 1;
  altClick(app, holder.querySelector('p'));
  assert.equal(audio.currentTime, 1, 'Alt+click does nothing when off');
  assert.equal(JSON.parse(app.window.localStorage.getItem('chatgpt-read-aloud-controls:prefs')).followAlong, false, 'remembered');

  toggle.click();
  altClick(app, holder.querySelector('p'));
  assert.ok(Math.abs(audio.currentTime - 2.25) < 0.01, 'back on');
});

test('holding Alt/Option alone over the reply previews the sentence a click would play', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { holder, button, at } = addReply(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  button.click();
  await app.loadClip('ra-1', { duration: 4 });
  await app.send('PAUSES', 'ra-1', { pauses: [[1.9, 2.3]] });
  const text = holder.querySelector('p').firstChild;
  at(text, text.data.indexOf('spread'));
  const doc = app.window.document;
  // The pointer is over the sentence, Alt not yet held: no preview
  doc.dispatchEvent(new app.window.MouseEvent('mousemove', { altKey: true, clientX: 5, clientY: 5 }));
  await tick(50);
  assert.equal(app.window.CSS.highlights.has('chatgpt-ra-preview'), false, 'no preview before Alt is held ~150 ms');
  // Hold Alt alone: after the arming delay the sentence previews
  doc.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'Alt' }));
  await tick(200);
  assert.equal(app.window.CSS.highlights.get('chatgpt-ra-preview')?.range.toString(), 'It spread west much later.');
  doc.dispatchEvent(new app.window.KeyboardEvent('keyup', { key: 'Alt' }));
  assert.equal(app.window.CSS.highlights.has('chatgpt-ra-preview'), false, 'cleared on release');
  doc.dispatchEvent(new app.window.MouseEvent('mousemove', { altKey: false, clientX: 5, clientY: 5 }));
  await tick(50);
  assert.equal(app.window.CSS.highlights.has('chatgpt-ra-preview'), false, 'no preview without Alt');
});

test('with Follow along already off, a new clip gets no text seeking', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  app.window.localStorage.setItem('chatgpt-read-aloud-controls:prefs', JSON.stringify({ followAlong: false }));
  const { holder, button, at } = addReply(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  button.click();
  const audio = await app.loadClip('ra-1', { duration: 4 });
  await app.send('PAUSES', 'ra-1', { pauses: [[1.9, 2.3]] });
  audio.currentTime = 1;
  const text = holder.querySelector('p').firstChild;
  at(text, text.data.indexOf('spread'));
  altClick(app, holder.querySelector('p'));
  assert.equal(audio.currentTime, 1);
  assert.equal(app.$('.follow-button').getAttribute('aria-pressed'), 'false');
});

test('Autoplay never starts a reply in another conversation after a chat switch', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { buttons, clicked } = addReplies(app);
  app.$('.continuous-button').click();
  buttons[0].click();
  const audio = await app.loadClip('ra-1');
  app.window.history.pushState({}, '', '/c/another-chat'); // the user switches chats; audio keeps playing
  await end(app, audio);
  assert.deepEqual(clicked, ['1']);
});

test('the Autoplay switch is named by its visible label first (for voice control)', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  assert.match(app.$('.continuous-button').getAttribute('aria-label'), /^Autoplay: /);
});

test('the sentence highlight follows playback as currentTime advances, with no Alt+click', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { button } = addReply(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  button.click();
  const audio = await app.loadClip('ra-1', { duration: 4 });
  await app.send('PAUSES', 'ra-1', { pauses: [[1.9, 2.3]] });

  audio.currentTime = 0;
  await tick(150); // one poll cycle
  assert.equal(
    app.window.CSS.highlights.get('chatgpt-ra-sentence').range.toString().trim(),
    'Tea began in ancient China.',
    'first sentence highlighted at the start',
  );
  audio.currentTime = 3; // past the pause, into the second sentence
  await tick(150);
  assert.equal(
    app.window.CSS.highlights.get('chatgpt-ra-sentence').range.toString(),
    'It spread west much later.',
    'the highlight advances on its own as the clip plays',
  );
});

test('a sentence split across text nodes, and offsets past a paragraph break, map correctly', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { holder, button, at } = addReply(app,
    '<p>Tea began in <em>ancient</em> China. It spread west much later.</p>' +
    '<p>Later still it reached Europe. Traders carried it far.</p>');
  button.click();
  const audio = await app.loadClip('ra-1', { duration: 8 });
  await app.send('PAUSES', 'ra-1', { pauses: [[1.8, 2.1], [3.7, 4.0], [6.0, 6.3]] });

  // The first sentence runs across three text nodes ("Tea began in "/"ancient"/" China.")
  audio.currentTime = 5;
  at(holder.querySelector('em').firstChild, 0);
  altClick(app, holder.querySelector('em'));
  assert.equal(audio.currentTime, 0, 'first sentence plays from the start');
  const first = app.window.CSS.highlights.get('chatgpt-ra-sentence').range;
  assert.notEqual(first.startContainer, first.endContainer, 'the highlight range spans more than one text node');
  assert.equal(first.toString().trim(), 'Tea began in ancient China.');

  // A sentence in the second paragraph: its offsets sit past the block separator
  at(holder.querySelectorAll('p')[1].firstChild, 0);
  altClick(app, holder.querySelectorAll('p')[1]);
  assert.ok(audio.currentTime > 3 && audio.currentTime < 5, `seeked into paragraph two: ${audio.currentTime}`);
  assert.equal(
    app.window.CSS.highlights.get('chatgpt-ra-sentence').range.toString().trim(),
    'Later still it reached Europe.',
  );
});

test('text in buttons, svg, .sr-only, .katex-mathml and aria-hidden is neither read nor highlighted', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  // Each UNSPOKEN kind wraps text that, if read, would shift the sentence map
  const { holder, button, at } = addReply(app,
    '<p>Tea began in ancient China.</p>' +
    '<p><button aria-label="Copy">Copy this</button>' +
    '<svg viewBox="0 0 1 1"><title>a vector label</title><text>vector words</text></svg>' +
    '<span class="sr-only">screen reader only words</span>' +
    // .katex-mathml standalone (not wrapped in .katex): a .katex ancestor would
    // instead trip buildSeekMap's whole-reply exclusion, a different path.
    '<span class="katex-mathml">x squared plus one</span>' +
    '<span aria-hidden="true">decorative aside text</span>' +
    'It spread west much later.</p>');
  button.click();
  const audio = await app.loadClip('ra-1', { duration: 4 });
  await app.send('PAUSES', 'ra-1', { pauses: [[1.9, 2.3]] });

  const p2 = holder.querySelectorAll('p')[1];
  const spoken = [...p2.childNodes].find((n) => n.nodeType === 3 && /It spread/.test(n.data));
  audio.currentTime = 0;
  at(spoken, 0);
  altClick(app, p2);
  assert.ok(audio.currentTime > 1.5, `seeked to the second spoken sentence: ${audio.currentTime}`);
  assert.equal(
    app.window.CSS.highlights.get('chatgpt-ra-sentence').range.toString(),
    'It spread west much later.',
    'only the spoken text is mapped; the hidden nodes are skipped',
  );
});

test('CJK replies segment on 。 and weight ideographs, so sentences align', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { holder, button, at } = addReply(app, '<p>これはお茶です。昔の中国で始まりました。</p>');
  button.click();
  // duration 7 s over ~54.4 ideograph-weight → rate ~0.129 (in band). If each
  // ideograph counted as a digit (×2) the rate would be ~0.19 and refused; as a
  // letter (×1) ~0.38 — so this pins the ×3 ideograph weight both ways.
  const audio = await app.loadClip('ra-1', { duration: 7 });
  await app.send('PAUSES', 'ra-1', { pauses: [[2.5, 2.8]] });

  const text = holder.querySelector('p').firstChild;
  audio.currentTime = 0;
  at(text, text.data.indexOf('昔'));
  altClick(app, holder.querySelector('p'));
  assert.ok(audio.currentTime > 2 && audio.currentTime < 4, `second CJK sentence: ${audio.currentTime}`);
  assert.equal(
    app.window.CSS.highlights.get('chatgpt-ra-sentence').range.toString(),
    '昔の中国で始まりました。',
  );
});

test('a long reply (60 sentences, ~240 pauses) still aligns a late sentence to its pause (RT-67)', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const N = 60;
  const duration = 100;
  const sentence = 'Alpha beta gamma delta.';
  const paragraph = Array(N).fill(sentence).join(' ');
  const { holder, button, at } = addReply(app, `<p>${paragraph}</p>`);
  button.click();
  const audio = await app.loadClip('ra-1', { duration });

  // Identical sentences, so sentence i is estimated at exactly i * duration / N,
  // which equals what timeSentences computes (equal weights → before[i]/total = i/N).
  const est = (i) => (i * duration) / N;
  const decoys = [];
  const reals = [];
  for (let i = 1; i < N; i++) {
    // Decoys: ≥0.3 s from every real pause, so a decoy match is clearly wrong;
    // 3 per gap gives >30 within a late sentence's reach, overflowing the cap.
    decoys.push([est(i) + 0.2, est(i) + 0.5], [est(i) + 0.6, est(i) + 0.9], [est(i) + 1.0, est(i) + 1.3]);
    // Real pause ends exactly at the estimate (so it is the nearest candidate).
    reals.push([est(i) - 0.4, est(i)]);
  }
  // Decoys listed BEFORE reals: without the nearest-first sort, slice(0, 30)
  // would keep only decoys and drop the real one.
  const pauses = [...decoys, ...reals];
  assert.ok(pauses.length > 220 && pauses.length < 250, `~240 pauses: ${pauses.length}`);
  await app.send('PAUSES', 'ra-1', { pauses });

  // Sentence 50 sits ~83 s in; its real pause ends exactly at est(50).
  const target = 50;
  const text = holder.querySelector('p').firstChild;
  at(text, target * (sentence.length + 1)); // identical sentences joined by one space
  audio.currentTime = 0;
  altClick(app, holder.querySelector('p'));
  const want = est(target) - 0.05; // snapped: the real pause end minus the lead-in
  // Tight tolerance: estimate-only (no candidates) lands 0.05 off; any decoy is ≥0.3 off.
  assert.ok(Math.abs(audio.currentTime - want) < 0.02, `late sentence snapped to its pause: ${audio.currentTime} (want ~${want.toFixed(2)})`);
});

// A genuine media error carries a MediaError on the element
const failWith = (audio, code = 3) => {
  Object.defineProperty(audio, 'error', { configurable: true, value: { code } });
  audio.setAttribute('src', 'blob:https://chatgpt.com/clip'); // a real src attribute, as the interceptor sets
  audio.dispatchEvent(new audio.ownerDocument.defaultView.Event('error'));
};

test('RT-81: a media error on the bound clip surfaces the error', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const audio = await app.loadClip('ra-1', { duration: 30 });
  failWith(audio);
  await tick();
  assert.ok(app.shown('.error-message'), 'the error is surfaced');
  // ChatGPT holds only our silent copy of a clip that already downloaded, so
  // "try again" would not help: the copy says what does (RT-99)
  assert.match(app.$('.error-text').textContent, /Reload the page/);
  assert.doesNotMatch(app.$('.error-text').textContent, /Try Read aloud again/);
});

test('RT-81: a media error during an auto-advance stops the chain (the next user clip is focused and counts)', async (t) => {
  const app = await loadPlayer({ runtimeId: 'bgilonanhcpkjfeldiaalcnmilafljac' }); // store build counts plays
  t.after(app.close);
  const { buttons } = addReplies(app);
  app.$('.continuous-button').click();
  buttons[0].click();
  const a = await app.loadClip('ra-1', { duration: 30 }); // user clip A (counted)
  const plays = () => JSON.parse(app.window.localStorage.getItem('chatgpt-read-aloud-controls:rating') ?? '{}').plays;
  assert.equal(plays(), 1);
  await end(app, a); // A ends -> auto-advance begins (autoAdvancing = true); A is still the bound element
  failWith(a); // A errors during the advance window
  await tick();
  assert.ok(app.shown('.error-message'), 'the error is surfaced');
  // The error cleared autoAdvancing, so a fresh user-started clip is focused and counts
  await app.loadClip('ra-3', { duration: 20 });
  await tick(150);
  assert.equal(app.player().contains(app.window.document.activeElement), true, 'focus returns to the player');
  assert.equal(plays(), 2, 'the chain stopped: the next clip is treated as user-started');
});

test('RT-81: a decode error while the clip is still streaming shows no error (the interceptor swaps the full clip)', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const audio = await streamClip(app); // dataset.streaming === 'true'
  failWith(audio); // a mid-stream decode error
  await tick();
  assert.ok(!app.shown('.error-message'), 'no error state: the full-clip swap happens silently');
  assert.equal(await app.command('rewind'), true, 'controls stay usable');
});

test('RT-81: a media error on an element already replaced by a newer clip is ignored', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const old = await app.loadClip('ra-1', { duration: 30 });
  await app.loadClip('ra-2', { duration: 30 }); // a newer read-aloud takes over
  failWith(old); // the old element errors late, with a real MediaError
  await tick();
  assert.ok(!app.shown('.error-message'), 'the stale element error does not disturb the current clip');
});

test('RT-89: only the element\u2019s own mark makes a timeline approximate; a flag on a page message does not', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-1', { fromClick: true });
  const audio = app.addAudio('ra-1', { duration: 60 });
  // (the interceptor stopped sending this flag once every clip could be streamed)
  await app.send('SYNTHESIZE_REQUEST_COMPLETED', 'ra-1', { approximateTimeline: true });
  await app.send('PAUSES', 'ra-1', { pauses: [[41.5, 42.3]] });
  audio.currentTime = 30;
  await app.command('forward');
  assert.equal(audio.currentTime, 42.25, 'still snaps to the phrase start: the flag is not read');
});

test('RT-89: an approximate-timeline clip turns off text seeking', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { holder, button, at } = addReply(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  button.click();
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-1', { fromClick: true });
  const audio = app.addAudio('ra-1', { duration: 4 }); // a duration that would otherwise build a map
  audio.dataset.approximate = 'true'; // the stream fell back to the full Blob
  await app.send('SYNTHESIZE_REQUEST_COMPLETED', 'ra-1');
  await app.send('PAUSES', 'ra-1', { pauses: [[1.9, 2.3]] });
  audio.currentTime = 1;
  const text = holder.querySelector('p').firstChild;
  at(text, text.data.indexOf('spread'));
  altClick(app, holder.querySelector('p'));
  assert.equal(audio.currentTime, 1, 'no seek map on an approximate clip: Alt+click does not seek');
});

test('RT-89: a fresh clip that fell back to the full Blob (dataset.approximate) also turns off phrase snapping', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-1', { fromClick: true });
  const audio = app.addAudio('ra-1', { duration: 60 });
  audio.dataset.approximate = 'true'; // the interceptor's playFullClip marks the element (no COMPLETED flag)
  await app.send('SYNTHESIZE_REQUEST_COMPLETED', 'ra-1');
  await app.send('PAUSES', 'ra-1', { pauses: [[41.5, 42.3]] });
  audio.currentTime = 30;
  await app.command('forward');
  assert.equal(audio.currentTime, 40, 'dataset.approximate turns phrase snapping off (exact 10 s skip)');
});

test('RT-90: closing a finished clip tells the interceptor to drop it too', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  await app.loadClip('ra-1'); // a fully downloaded, non-streaming clip
  app.$('.close-button').click();
  assert.deepEqual(app.posted.filter((m) => m.type === 'CANCEL_PLAYBACK').map((m) => m.requestId), ['ra-1']);
});

test('RT-68: a clicked clip whose reply cannot be found warns once', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  // A Read aloud button with no message-id holder anywhere above it
  const button = app.window.document.createElement('button');
  button.setAttribute('aria-label', 'Read aloud');
  app.window.document.body.insertBefore(button, app.player());
  button.click();
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-1', { fromClick: true });
  app.addAudio('ra-1', { duration: 10 });
  await app.send('SYNTHESIZE_REQUEST_COMPLETED', 'ra-1');
  // buildSeekMap runs on each PAUSES; send twice to pin the warn-once latch
  await app.send('PAUSES', 'ra-1', { pauses: [[2, 3]] });
  await app.send('PAUSES', 'ra-1', { pauses: [[2, 3], [5, 6]] });
  assert.equal(app.warnings.filter((w) => /could not find the reply/.test(w)).length, 1);
});

test('RT-76: a forged message with no request id cannot disrupt a playing clip', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  await app.loadClip('ra-1');
  app.window.dispatchEvent(new app.window.MessageEvent('message', {
    data: { source: SOURCE, type: 'REPLAY_UNAVAILABLE' }, // no requestId
    source: app.window,
  }));
  await tick();
  assert.ok(!app.shown('.error-message'), 'no error from a forged no-id message');
  assert.ok(!app.player().classList.contains('disabled'), 'the clip is untouched');
});

test('RT-76: closing a streamed clip also releases its MediaSource object URL', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const revoked = [];
  app.window.URL.revokeObjectURL = (u) => revoked.push(u);
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-1', { fromClick: true });
  const audio = app.addAudio('ra-1', { src: 'blob:https://chatgpt.com/mediasource' });
  audio.dataset.streaming = 'true';
  await app.send('SYNTHESIZE_REQUEST_STREAMING', 'ra-1');
  audio.dataset.downloadUrl = 'blob:https://chatgpt.com/full';
  delete audio.dataset.streaming; // the download finished
  await app.send('SYNTHESIZE_REQUEST_COMPLETED', 'ra-1');
  app.$('.close-button').click();
  assert.ok(revoked.includes('blob:https://chatgpt.com/mediasource'), `stream URL freed: ${revoked.join()}`);
});

test('RT-76: a dropped clip mid auto-advance clears the flag, so the next user clip is focused and counts', async (t) => {
  const app = await loadPlayer({ runtimeId: 'bgilonanhcpkjfeldiaalcnmilafljac' }); // store build counts plays
  t.after(app.close);
  const { buttons } = addReplies(app);
  app.$('.continuous-button').click();
  buttons[0].click();
  const plays = () => JSON.parse(app.window.localStorage.getItem('chatgpt-read-aloud-controls:rating') ?? '{}').plays;
  await end(app, await app.loadClip('ra-1')); // user clip ends -> auto-advance begins (flag set)
  assert.equal(plays(), 1, 'the user clip counted');
  await app.send('REPLAY_UNAVAILABLE', 'ra-2'); // the advanced reply's clip was dropped
  // The user now starts a fresh clip; the cleared flag makes it a user clip
  buttons[1].click();
  await app.loadClip('ra-3', { duration: 20 });
  await tick(150);
  assert.equal(app.player().contains(app.window.document.activeElement), true, 'the user clip takes focus');
  assert.equal(plays(), 2, 'the user clip counts for the rating (not treated as an auto-advance)');
});

// ---- PR 4 (1.7.0): Follow along correctness + strings ------------------------

// Replace a reply's node with a brand-new one carrying the same attributes and
// content, the way ChatGPT remounts a message (RT-73)
function remount(app, holder, html) {
  const fresh = app.window.document.createElement(holder.tagName);
  for (const a of holder.attributes) fresh.setAttribute(a.name, a.value);
  fresh.innerHTML = html;
  holder.replaceWith(fresh);
  return fresh;
}

test('RT-73: the highlight resumes after ChatGPT remounts the reply (same message id)', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const html = '<p>Tea began in ancient China. It spread west much later.</p>';
  const { holder, button } = addReply(app, html);
  button.click();
  const audio = await app.loadClip('ra-1', { duration: 4 });
  await app.send('PAUSES', 'ra-1', { pauses: [[1.9, 2.3]] });
  audio.currentTime = 0;
  await tick(150);
  assert.equal(app.window.CSS.highlights.get('chatgpt-ra-sentence').range.toString().trim(), 'Tea began in ancient China.');
  // ChatGPT re-renders the reply: same id, brand-new nodes
  const fresh = remount(app, holder, html);
  await tick(250); // poll drops the stale map, then rebuilds from the message id
  const h = app.window.CSS.highlights.get('chatgpt-ra-sentence');
  assert.equal(h.range.toString().trim(), 'Tea began in ancient China.', 'highlight resumes on the new node');
  assert.equal(h.range.startContainer.isConnected, true, 'the highlight is on the live node, not a detached one');
  assert.ok(fresh.contains(h.range.startContainer), 'highlight is inside the remounted reply');
});

test('RT-73: switching away drops the map and highlight (no detached-DOM retention)', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { holder, button } = addReply(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  button.click();
  const audio = await app.loadClip('ra-1', { duration: 4 });
  await app.send('PAUSES', 'ra-1', { pauses: [[1.9, 2.3]] });
  audio.currentTime = 0;
  await tick(150);
  assert.equal(app.window.CSS.highlights.size, 1, 'highlighted while the reply is present');
  // The user switches chats: the SPA removes the old reply and changes the path
  app.window.history.pushState({}, '', '/c/another');
  holder.remove();
  await tick(250);
  assert.equal(app.window.CSS.highlights.has('chatgpt-ra-sentence'), false, 'highlight dropped after switching away');
  // The map is gone and stays gone: advancing the clip never re-highlights
  audio.currentTime = 3;
  await tick(250);
  assert.equal(app.window.CSS.highlights.has('chatgpt-ra-sentence'), false, 'no highlight resurrected from detached nodes');
});

test('RT-73: a chat switch during the download still builds the map when the reply returns', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const html = '<p>Tea began in ancient China. It spread west much later.</p>';
  const { holder, button } = addReply(app, html);
  button.click();
  // Switch away before the clip finishes: the reply is gone and the path differs
  app.window.history.pushState({}, '', '/c/another');
  holder.remove();
  const audio = await app.loadClip('ra-1', { duration: 4 });
  await app.send('PAUSES', 'ra-1', { pauses: [[1.9, 2.3]] });
  await tick(150);
  assert.equal(app.window.CSS.highlights.has('chatgpt-ra-sentence'), false, 'no map while the reply is away');
  // Switch back: same path, the reply returns with the same id
  app.window.history.pushState({}, '', '/c/test');
  const fresh = app.window.document.createElement('div');
  fresh.setAttribute('data-dil-message-id', 'm1');
  fresh.innerHTML = html;
  app.window.document.body.insertBefore(fresh, app.player());
  audio.currentTime = 0;
  await tick(250);
  assert.equal(
    app.window.CSS.highlights.get('chatgpt-ra-sentence')?.range.toString().trim(),
    'Tea began in ancient China.',
    'the map is built once the reply is back',
  );
});

test('RT-84: the Follow button shows an unavailable state on a code reply, keeping the preference', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { button } = addReply(app, '<p>Here is code. It runs fast.</p><pre>x = 1</pre>');
  button.click();
  await app.loadClip('ra-1', { duration: 3 });
  await app.send('PAUSES', 'ra-1', { pauses: [[1.9, 2.3]] });
  const follow = app.$('.follow-button');
  assert.equal(follow.dataset.state, 'unavailable', 'no map for a code reply');
  assert.equal(follow.getAttribute('aria-pressed'), 'true', 'the preference (on) is unchanged');
  assert.match(follow.getAttribute('title'), /Not available for this reply/);
  assert.equal(app.$('#chatgpt-ra-follow-status').textContent, 'Not available for this reply', 'status for screen readers');
});

test('RT-84: the Follow button shows a loading state until the audio has loaded', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-1');
  const follow = app.$('.follow-button');
  assert.equal(follow.dataset.state, 'loading');
  assert.equal(follow.getAttribute('aria-pressed'), 'true');
  assert.match(follow.getAttribute('title'), /Available once the audio has loaded/);
});

test('RT-84: the Follow button shows the active state when a map exists, and off when the preference is off', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { button } = addReply(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  button.click();
  await app.loadClip('ra-1', { duration: 4 });
  await app.send('PAUSES', 'ra-1', { pauses: [[1.9, 2.3]] });
  const follow = app.$('.follow-button');
  assert.equal(follow.dataset.state, 'active', 'map present');
  follow.click(); // turn it off
  assert.equal(follow.dataset.state, 'off');
  assert.equal(follow.getAttribute('aria-pressed'), 'false');
});

test('1.8.0 Follow-icon contrast: the dimmed loading/unavailable icon clears 3:1 over the on-state fill', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const css = [...app.window.document.querySelectorAll('style')].map((s) => s.textContent).join('\n');
  const rule = (selector) =>
    css.match(new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`))?.[1] ?? '';
  const rgba = (body) => {
    const m = body.match(/background:\s*rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)/);
    return m && { c: [1, 2, 3].map((i) => Number(m[i])), a: parseFloat(m[4]) };
  };
  const over = (fg, a, bg) => fg.map((v, i) => a * v + (1 - a) * bg[i]);
  const white = [255, 255, 255];

  // The icon's real backdrop on ChatGPT's white theme (the worst case): the
  // pill tint, then the "on" button's own green fill — and its darker hover
  // fill — on top, all composited over white.
  const pillM = rgba(rule('#custom-chatgpt-audio-player'));
  assert.ok(pillM, 'the pill has a translucent tint over the page');
  const pill = over(pillM.c, pillM.a, white);
  const fillM = rgba(rule("#custom-chatgpt-audio-player .follow-button[aria-pressed='true']"));
  const hoverM = rgba(rule("#custom-chatgpt-audio-player .follow-button[aria-pressed='true']:hover"));
  assert.ok(fillM && hoverM, 'the on-state fill and its hover variant exist');
  const bgFill = over(fillM.c, fillM.a, pill);
  const bgHover = over(hoverM.c, hoverM.a, pill);

  // The shared dim applied to the loading/unavailable icon
  const dim = parseFloat(
    rule("#custom-chatgpt-audio-player .follow-button[data-state='unavailable'] svg").match(/opacity:\s*([\d.]+)/)[1],
  );
  const color = (selector) => {
    const [, r, g, b] = rule(selector).match(/#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i);
    return [r, g, b].map((h) => parseInt(h, 16));
  };
  const lin = (c) => ((c /= 255), c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  const lum = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  const ratio = (a, b) => {
    const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  // The icon is stroked in the button's colour at `dim` opacity over its backdrop
  const iconRatio = (sel, bg) => ratio(over(color(sel), dim, bg), bg);

  for (const [label, bg] of [['fill', bgFill], ['hover fill', bgHover]]) {
    const loading = iconRatio("#custom-chatgpt-audio-player .follow-button[data-state='loading']", bg);
    const unavailable = iconRatio("#custom-chatgpt-audio-player .follow-button[data-state='unavailable']", bg);
    assert.ok(loading >= 3, `loading icon over ${label} ${loading.toFixed(2)}:1 must clear 3:1`);
    assert.ok(unavailable >= 3, `unavailable icon over ${label} ${unavailable.toFixed(2)}:1 must clear 3:1`);
  }
  // States stay distinguishable: active is undimmed, so it reads brighter
  const active = ratio(color("#custom-chatgpt-audio-player .follow-button[data-state='active']"), bgFill);
  const loadingFill = iconRatio("#custom-chatgpt-audio-player .follow-button[data-state='loading']", bgFill);
  assert.ok(active > loadingFill, 'active (undimmed) still reads brighter than the dimmed states');
});

test('RT-72: the one-time coach mark shows the first time Follow along is available, then not again', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { button } = addReply(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  button.click();
  await app.loadClip('ra-1', { duration: 4 });
  await app.send('PAUSES', 'ra-1', { pauses: [[1.9, 2.3]] });
  assert.equal(
    app.$('.tip').textContent,
    'New: the sentence being read is highlighted and the page scrolls to follow it as you listen.',
    'coach mark shown once',
  );
  // It must actually be on screen, not folded away, to count as shown
  assert.ok(!app.player().classList.contains('mini'), 'player is unfolded so the coach is visible');
  assert.equal(JSON.parse(app.window.localStorage.getItem('chatgpt-read-aloud-controls:coach')).follow, true, 'remembered');

  const app2 = await loadPlayer();
  t.after(app2.close);
  app2.window.localStorage.setItem('chatgpt-read-aloud-controls:coach', JSON.stringify({ follow: true }));
  const { button: b2 } = addReply(app2, '<p>Tea began in ancient China. It spread west much later.</p>');
  b2.click();
  await app2.loadClip('ra-1', { duration: 4 });
  await app2.send('PAUSES', 'ra-1', { pauses: [[1.9, 2.3]] });
  const tip = app2.$('.tip');
  assert.notEqual(tip.textContent, 'New: the sentence being read is highlighted and the page scrolls to follow it as you listen.', 'no coach the second time');
  assert.match(tip.textContent, /click a sentence to play from there/, 'the seek tip shows as soon as the map is available');
  assert.equal(tip.querySelector('kbd')?.textContent, 'Alt');
});

test('1.8.0 stale coach: holdTip is reset per clip, so a clip after an early close is not frozen on the coach line', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const coach = 'New: the sentence being read is highlighted and the page scrolls to follow it as you listen.';
  const { button } = addReply(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  button.click();
  await app.loadClip('ra-1', { duration: 4 });
  await app.send('PAUSES', 'ra-1', { pauses: [[1.9, 2.3]] });
  assert.equal(app.$('.tip').textContent, coach, 'the one-time coach shows on the first clip (holdTip set)');

  // Close within one tip rotation: rotateTip (6s) never fires, so holdTip is
  // only cleared if the next clip's reset clears it.
  app.$('.close-button').click();

  // A fresh clip: the coach is already spent, so the seek tip should render.
  button.click();
  await app.loadClip('ra-2', { duration: 4 });
  await app.send('PAUSES', 'ra-2', { pauses: [[1.9, 2.3]] });
  const tip = app.$('.tip');
  assert.notEqual(tip.textContent, coach, 'the next clip is not stuck on the stale coach line');
  assert.match(tip.textContent, /click a sentence to play from there/, 'the seek tip renders, proving holdTip was cleared');
});

test('RT-75: an Alt chord (Alt+Shift+J) does not preview', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { holder, button, at } = addReply(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  button.click();
  await app.loadClip('ra-1', { duration: 4 });
  await app.send('PAUSES', 'ra-1', { pauses: [[1.9, 2.3]] });
  const text = holder.querySelector('p').firstChild;
  at(text, text.data.indexOf('spread'));
  const doc = app.window.document;
  doc.dispatchEvent(new app.window.MouseEvent('mousemove', { altKey: true, clientX: 5, clientY: 5 }));
  doc.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'Alt' }));
  doc.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'Shift', altKey: true, shiftKey: true }));
  doc.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'J', altKey: true, shiftKey: true }));
  await tick(220);
  assert.equal(app.window.CSS.highlights.has('chatgpt-ra-preview'), false, 'the shortcut chord never previews');
});

test('RT-75: AltGr (Ctrl+Alt) click passes through to ChatGPT instead of seeking', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { holder, button, at } = addReply(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  button.click();
  const audio = await app.loadClip('ra-1', { duration: 4 });
  await app.send('PAUSES', 'ra-1', { pauses: [[1.9, 2.3]] });
  audio.currentTime = 1;
  at(holder.querySelector('p').firstChild, 40);
  const event = new app.window.MouseEvent('click', { bubbles: true, cancelable: true, altKey: true, ctrlKey: true });
  holder.querySelector('p').dispatchEvent(event);
  assert.equal(audio.currentTime, 1, 'AltGr+click does not seek');
  assert.equal(event.defaultPrevented, false, 'the click is left for ChatGPT');
});

test('RT-75: holding Option while typing in the composer does not preview', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { holder, button, at } = addReply(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  button.click();
  await app.loadClip('ra-1', { duration: 4 });
  await app.send('PAUSES', 'ra-1', { pauses: [[1.9, 2.3]] });
  const text = holder.querySelector('p').firstChild;
  at(text, text.data.indexOf('spread'));
  const doc = app.window.document;
  doc.getElementById('composer').focus();
  doc.dispatchEvent(new app.window.MouseEvent('mousemove', { altKey: true, clientX: 5, clientY: 5 }));
  doc.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'Alt' }));
  await tick(220);
  assert.equal(app.window.CSS.highlights.has('chatgpt-ra-preview'), false, 'no preview while the composer has focus');
});

test('RT-91: the alignment match ratio no longer refuses a map (log-only gate)', async (t) => {
  // Five sentences with a pause at only one boundary: the old confidence gate
  // refused this, but the DP almost always picks some pause, so the ratio
  // dropped accurate maps and caught no bad ones — it is now logged, not used.
  const app = await loadPlayer();
  t.after(app.close);
  const sentence = 'Alpha beta gamma delta.';
  const { holder, button, at } = addReply(app, `<p>${[sentence, sentence, sentence, sentence, sentence].join(' ')}</p>`);
  button.click();
  const audio = await app.loadClip('ra-1', { duration: 10 });
  await app.send('PAUSES', 'ra-1', { pauses: [[3.6, 4.0]] }); // just one interior pause
  audio.currentTime = 5;
  const p = holder.querySelector('p').firstChild;
  at(p, p.data.indexOf('delta. Alpha') + 8); // inside the 2nd sentence
  altClick(app, holder.querySelector('p'));
  assert.notEqual(audio.currentTime, 5, 'a sparse-pause reply still gets a map');
});

test('RT-91: a number/URL-heavy reply is refused by text, ordinary prose keeps its map', async () => {
  for (const [html, target, expectSeek] of [
    ['<p>Tea began in ancient China. It spread west much later.</p>', 'spread', true],
    ['<p>See https://example.com/a/b/c now. Totals 12345 67890 24680 13579 here.</p>', 'Totals', false],
  ]) {
    const app = await loadPlayer();
    const { holder, button, at } = addReply(app, html);
    button.click();
    const audio = await app.loadClip('ra-1', { duration: 4 });
    await app.send('PAUSES', 'ra-1', { pauses: [[1.9, 2.3]] });
    audio.currentTime = 1;
    const text = holder.querySelector('p').firstChild;
    at(text, text.data.indexOf(target));
    altClick(app, holder.querySelector('p'));
    if (expectSeek) assert.notEqual(audio.currentTime, 1, `prose seeks: ${html}`);
    else assert.equal(audio.currentTime, 1, `number/URL-heavy refused: ${html}`);
    app.close();
  }
});

test('RT-91: non-ASCII digits weigh like ASCII digits (\\p{Nd})', async (t) => {
  // These Arabic-Indic digits are ~25% of the spoken weight — just under the
  // number-heavy refusal. With the old /[0-9]/ test they weighed 0.2 each, so
  // the reply's total shrank and the digit share crossed the threshold, wrongly
  // refusing the map. With \p{Nd} they weigh 2 and the reply keeps its map.
  const app = await loadPlayer();
  t.after(app.close);
  const { holder, button, at } = addReply(app, '<p>The report at ٣٣٣٣ went well today. We expect ٤٤٤٤ more quite soon.</p>');
  button.click();
  const audio = await app.loadClip('ra-1', { duration: 6 });
  await app.send('PAUSES', 'ra-1', { pauses: [[2.8, 3.1]] });
  audio.currentTime = 0;
  const text = holder.querySelector('p').firstChild;
  at(text, text.data.indexOf('more'));
  altClick(app, holder.querySelector('p'));
  assert.ok(audio.currentTime > 2, `the second sentence seeks past the pause: ${audio.currentTime}`);
});

test('RT-91: the alignment is not recomputed when the inputs are unchanged (markLoaded / toggle)', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { button } = addReply(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  button.click();
  await app.loadClip('ra-1', { duration: 4 });
  // Count how many times the sentence segmenter is constructed (once per DP run)
  let segCount = 0;
  const RealSeg = app.window.Intl.Segmenter;
  app.window.Intl.Segmenter = function (...a) { segCount++; return new RealSeg(...a); };
  await app.send('PAUSES', 'ra-1', { pauses: [[1.9, 2.3]] });
  assert.equal(segCount, 1, 'the alignment runs once when the pauses arrive');
  const follow = app.$('.follow-button');
  follow.click(); // off
  follow.click(); // on again: rebuilds from the same inputs
  assert.equal(segCount, 1, 'toggling Follow along reuses the cached alignment');
});

// ---- PR 4 review fixes (Fable 5.2) ------------------------------------------

test('RT-84: empty PAUSES means "no pauses" -> the Follow button goes unavailable', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { button } = addReply(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  button.click();
  await app.loadClip('ra-1', { duration: 4 });
  await app.send('PAUSES', 'ra-1', { pauses: [] }); // the interceptor found none
  assert.equal(app.$('.follow-button').dataset.state, 'unavailable');
  assert.match(app.$('.follow-button').getAttribute('title'), /Not available for this reply/);
});

test('RT-84: when no PAUSES ever arrives, the Follow button times out of "loading"', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { button } = addReply(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  button.click();
  await app.loadClip('ra-1', { duration: 4 }); // loaded, but PAUSES never sent
  assert.equal(app.$('.follow-button').dataset.state, 'loading', 'waits briefly for pauses');
  await tick(3200); // past the PAUSES timeout; the poll flips it
  assert.equal(app.$('.follow-button').dataset.state, 'unavailable', 'gives up waiting');
});

test('RT-84: the Follow button keeps a stable aria-label; the note lives in a separate status', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { button } = addReply(app, '<p>Here is code. It runs fast.</p><pre>x = 1</pre>');
  button.click();
  await app.loadClip('ra-1', { duration: 3 });
  await app.send('PAUSES', 'ra-1', { pauses: [[1.9, 2.3]] });
  const follow = app.$('.follow-button');
  assert.equal(follow.dataset.state, 'unavailable');
  // aria-label is the stable base string (no state note appended)
  assert.equal(follow.getAttribute('aria-label'), 'Follow along: highlight and scroll to the sentence being read, Alt+click a sentence to jump to it');
  // the note is in the title and a separate describedby status, not read twice
  assert.match(follow.getAttribute('title'), /Not available for this reply$/);
  const status = app.$('#chatgpt-ra-follow-status');
  assert.notEqual(status.parentElement, follow, 'status lives outside the button');
  assert.equal(status.hasAttribute('aria-live'), false, 'no aria-live inside the control');
  assert.equal(status.textContent, 'Not available for this reply');
});

test('RT-73/#6: a genuine text change (same id) invalidates the cached alignment', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const html1 = '<p>Tea began in ancient China. It spread west much later.</p>';
  const { holder, button } = addReply(app, html1);
  button.click();
  const audio = await app.loadClip('ra-1', { duration: 4 });
  await app.send('PAUSES', 'ra-1', { pauses: [[1.9, 2.3]] });
  audio.currentTime = 0;
  await tick(150);
  assert.match(app.window.CSS.highlights.get('chatgpt-ra-sentence').range.toString(), /Tea began/);
  // ChatGPT re-renders the same message with different text
  remount(app, holder, '<p>Coffee came from Ethiopia first. Traders carried it north.</p>');
  await tick(1500); // the settling retries lapse, then the map is rebuilt from the new text
  assert.match(
    app.window.CSS.highlights.get('chatgpt-ra-sentence').range.toString(),
    /Coffee came from Ethiopia/,
    'the highlight follows the new text',
  );
});

test('RT-75: holding Option in a contenteditable composer does not preview', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { holder, button, at } = addReply(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  const ce = app.window.document.createElement('div');
  ce.setAttribute('contenteditable', 'true');
  app.window.document.body.appendChild(ce);
  button.click();
  await app.loadClip('ra-1', { duration: 4 });
  await app.send('PAUSES', 'ra-1', { pauses: [[1.9, 2.3]] });
  const text = holder.querySelector('p').firstChild;
  at(text, text.data.indexOf('spread'));
  const doc = app.window.document;
  ce.focus();
  doc.dispatchEvent(new app.window.MouseEvent('mousemove', { altKey: true, clientX: 5, clientY: 5 }));
  doc.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'Alt' }));
  await tick(220);
  assert.equal(app.window.CSS.highlights.has('chatgpt-ra-preview'), false, 'no preview while editing');
});

test('RT-75: Cmd+Option (metaKey) click passes through to ChatGPT instead of seeking', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { holder, button, at } = addReply(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  button.click();
  const audio = await app.loadClip('ra-1', { duration: 4 });
  await app.send('PAUSES', 'ra-1', { pauses: [[1.9, 2.3]] });
  audio.currentTime = 1;
  at(holder.querySelector('p').firstChild, 40);
  const event = new app.window.MouseEvent('click', { bubbles: true, cancelable: true, altKey: true, metaKey: true });
  holder.querySelector('p').dispatchEvent(event);
  assert.equal(audio.currentTime, 1, 'Cmd+Option+click does not seek');
  assert.equal(event.defaultPrevented, false, 'the click is left for ChatGPT');
});

test('RT-72: the coach mark unfolds a folded player so it is actually seen', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { button } = addReply(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  button.click();
  await app.loadClip('ra-1', { duration: 4 });
  app.player().classList.add('mini'); // folded away before the map is ready
  await app.send('PAUSES', 'ra-1', { pauses: [[1.9, 2.3]] });
  assert.ok(!app.player().classList.contains('mini'), 'the coach unfolds the player');
  assert.equal(
    app.$('.tip').textContent,
    'New: the sentence being read is highlighted and the page scrolls to follow it as you listen.',
    'coach is shown once the player is visible',
  );
});

// ---- PR 5 (1.7.0): sentence stepping -----------------------------------------

// Step forward through every sentence start, returning the times (stepping
// forward is unaffected by the Previous double-press window).
async function sentenceStarts(app, audio) {
  const starts = [0];
  audio.currentTime = 0;
  for (let i = 0; i < 12; i++) {
    const before = audio.currentTime;
    app.mediaSession.handlers.nexttrack();
    if (audio.currentTime <= before + 0.001) break;
    starts.push(audio.currentTime);
  }
  return starts;
}

const threeSentenceReply = '<p>Tea began in ancient China. It spread west much later. Traders carried it far and wide.</p>';
async function stepClip(app) {
  const { holder, button } = addReply(app, threeSentenceReply);
  button.click();
  const audio = await app.loadClip('ra-1', { duration: 9 });
  await app.send('PAUSES', 'ra-1', { pauses: [[2.7, 3.0], [5.7, 6.0]] });
  return { audio, holder };
}

test('media next steps by sentence; next on the last sentence does nothing', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { audio } = await stepClip(app);
  const starts = await sentenceStarts(app, audio);
  assert.equal(starts.length, 3, `three sentence starts: ${starts}`);
  audio.currentTime = starts[2];
  app.mediaSession.handlers.nexttrack();
  assert.ok(Math.abs(audio.currentTime - starts[2]) < 0.01, 'no sentence after the last: no-op');
});

test('media Previous restarts the current sentence; a quick second Previous steps back (double-press)', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { audio } = await stepClip(app);
  const starts = await sentenceStarts(app, audio);
  // Mid third sentence: a single Previous (no recent press) restarts it
  audio.currentTime = starts[2] + 0.8;
  app.mediaSession.handlers.previoustrack();
  assert.ok(Math.abs(audio.currentTime - starts[2]) < 0.01, `single Previous restarts the current sentence: ${audio.currentTime}`);
  // A second Previous right away (within the window) steps to the one before
  app.mediaSession.handlers.previoustrack();
  assert.ok(Math.abs(audio.currentTime - starts[1]) < 0.01, `double Previous steps back one: ${audio.currentTime} (want ${starts[1]})`);
});

test('without a seek map, media previous/next fall back to ±10 seconds', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const audio = await app.loadClip('ra-1', { duration: 60 }); // no reply/pauses -> no map
  audio.currentTime = 30;
  app.mediaSession.handlers.nexttrack();
  assert.equal(audio.currentTime, 40, 'next falls back to +10 s');
  app.mediaSession.handlers.previoustrack();
  assert.equal(audio.currentTime, 30, 'previous falls back to -10 s');
});

test('stepping keeps working from the cached alignment after the map is dropped', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { holder, button } = addReply(app, threeSentenceReply);
  button.click();
  const audio = await app.loadClip('ra-1', { duration: 9 });
  await app.send('PAUSES', 'ra-1', { pauses: [[2.7, 3.0], [5.7, 6.0]] });
  const starts = await sentenceStarts(app, audio);
  // The reply is detached (remount/switch away): the poll drops the live map,
  // but the cached alignment for this clip remains, so media keys still step.
  holder.remove();
  await tick(150);
  audio.currentTime = 0;
  app.mediaSession.handlers.nexttrack();
  assert.ok(Math.abs(audio.currentTime - starts[1]) < 0.01, `stepped by sentence from the cache, not ±10 s: ${audio.currentTime}`);
});

const shiftKey = (el, key) =>
  el.dispatchEvent(new el.ownerDocument.defaultView.KeyboardEvent('keydown', { key, shiftKey: true, bubbles: true, cancelable: true }));

test('Shift+→ steps forward by sentence; a plain arrow stays a ±5 s nudge', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { button } = addReply(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  button.click();
  const audio = await app.loadClip('ra-1', { duration: 4 });
  await app.send('PAUSES', 'ra-1', { pauses: [[1.9, 2.3]] });
  const bar = app.$('.progress-bar');
  audio.currentTime = 0;
  shiftKey(bar, 'ArrowRight');
  assert.ok(Math.abs(audio.currentTime - 2.25) < 0.01, `Shift+→ steps to the next sentence: ${audio.currentTime}`);
  audio.currentTime = 1;
  app.key(bar, 'ArrowRight');
  assert.equal(audio.currentTime, 4, 'plain → stays a ±5 s nudge (clamped), not a sentence step');
});

test('Shift+←/→ on the slider falls back to ±10 seconds without a map', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const audio = await app.loadClip('ra-1', { duration: 60 });
  const bar = app.$('.progress-bar');
  audio.currentTime = 30;
  shiftKey(bar, 'ArrowRight');
  assert.equal(audio.currentTime, 40, 'no map: Shift+→ is +10 s');
  shiftKey(bar, 'ArrowLeft');
  assert.equal(audio.currentTime, 30, 'no map: Shift+← is -10 s');
});

// ---- PR 5 (1.7.0): auto-scroll (part of Follow along) ------------------------
// Usable view in these tests is 0..600 (a composer-free scroller). Band = middle
// 60% => 120..480; desired top = 192.
const IN_BAND = { top: 200, bottom: 230, height: 30, left: 10, right: 110, width: 100 };
const NUDGE = { top: 520, bottom: 550, height: 30, left: 10, right: 110, width: 100 }; // visible, below the band
const OFFSCREEN = { top: 700, bottom: 740, height: 40, left: 10, right: 110, width: 100 }; // below the viewport

function scrollable(app, html) {
  const doc = app.window.document;
  const state = { rect: { ...IN_BAND }, rectFor: null, scrollHeight: 5000, clientHeight: 600, elFromPoint: null };
  const scroller = doc.createElement('div');
  scroller.style.overflowY = 'auto';
  Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => state.scrollHeight });
  Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => state.clientHeight });
  let topPos = 0;
  Object.defineProperty(scroller, 'scrollTop', { configurable: true, get: () => topPos, set: (v) => { topPos = v; } });
  scroller.getBoundingClientRect = () => ({ top: 0, bottom: state.clientHeight, left: 0, right: 800, width: 800, height: state.clientHeight });
  const scrolls = []; // our follow scrollBy calls
  const scrollTos = []; // cancel scrollTo calls
  // A real scroll emits a 'scroll' event (synchronously, while our own scroll is
  // in flight) and a 'scrollend' shortly after; model both so the own-scroll gate
  // and the in-flight clearing behave like a browser.
  scroller.scrollBy = (o) => {
    scrolls.push({ ...o });
    scroller.dispatchEvent(new app.window.Event('scroll'));
    queueMicrotask(() => scroller.dispatchEvent(new app.window.Event('scrollend')));
  };
  scroller.scrollTo = (o) => {
    scrollTos.push({ ...o });
    queueMicrotask(() => scroller.dispatchEvent(new app.window.Event('scrollend')));
  };
  const turn = doc.createElement('div');
  turn.innerHTML = `<div data-dil-message-id="m1">${html}</div><button aria-label="Read aloud">Read aloud</button>`;
  scroller.appendChild(turn);
  doc.body.insertBefore(scroller, app.player());
  app.window.Highlight = class { constructor(range) { this.range = range; } };
  app.window.CSS = { highlights: new Map() };
  app.window.Range.prototype.getBoundingClientRect = function () {
    return state.rectFor ? state.rectFor(this.toString()) : state.rect;
  };
  doc.elementFromPoint = () => state.elFromPoint; // null unless a test sets a composer
  const winScrolls = [];
  app.window.scrollBy = (o) => winScrolls.push(o);
  return { scroller, scrolls, scrollTos, winScrolls, state, turn, reply: turn.firstElementChild, button: turn.querySelector('button') };
}

// Follow a reply, run a poll so the scroller is tracked and a first measure ran.
async function follow(app, s, rect = IN_BAND) {
  s.state.rect = { ...rect };
  s.button.click();
  const audio = await app.loadClip('ra-1', { duration: 4 });
  await app.send('PAUSES', 'ra-1', { pauses: [[1.9, 2.3]] });
  audio.currentTime = 0;
  await tick(150);
  return audio;
}
const dispatchIn = (app, el, type, init = {}) => el.dispatchEvent(new app.window.Event(type, { bubbles: true, ...init }));

test('auto-scroll scrolls the reply into view when the sentence leaves the comfort band', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const s = scrollable(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  await follow(app, s, NUDGE);
  assert.ok(s.scrolls.length > 0, 'scrolled to follow the sentence');
  assert.ok(s.scrolls[0].top > 0, `scrolled down toward the sentence: ${s.scrolls[0].top}`);
  assert.equal(s.scrolls[0].behavior, 'smooth', 'smooth by default (small hop, no reduced motion)');
});

test('auto-scroll does not scroll while the sentence is inside the comfort band', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const s = scrollable(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  await follow(app, s, IN_BAND);
  await tick(250);
  assert.equal(s.scrolls.length, 0, 'in band: no scroll');
});

test('auto-scroll scrolls the reply’s own container, never the window', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const s = scrollable(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  await follow(app, s, NUDGE);
  assert.ok(s.scrolls.length > 0, 'scrolled the ancestor container');
  assert.equal(s.winScrolls.length, 0, 'the window was never scrolled');
});

test('auto-scroll is instant under reduced motion, smooth otherwise', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  app.window.matchMedia = (q) => ({ matches: /reduce/.test(q), media: q, addEventListener() {}, removeEventListener() {} });
  const s = scrollable(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  await follow(app, s, NUDGE);
  assert.ok(s.scrolls.length > 0 && s.scrolls[0].behavior === 'instant', 'instant under reduced motion');
});

test('a far (unreachable) target does not loop: delta clamped, tiny delta skipped (RT fix 2)', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const s = scrollable(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  // Pin the scroller at the very bottom; the sentence sits below the viewport.
  // The scroll is clamped to the remaining range (0) and skipped as < 2 px.
  s.state.scrollHeight = 1200;
  s.state.clientHeight = 600;
  await follow(app, s, IN_BAND);
  s.scroller.scrollTop = 600; // max = scrollHeight - clientHeight
  s.state.rect = { ...OFFSCREEN };
  await tick(250);
  assert.equal(s.scrolls.length, 0, 'no scroll when the target is already past the scroll range');
});

test('auto-scroll holds while ChatGPT is generating (stop-generating control)', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const s = scrollable(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  const stop = app.window.document.createElement('button');
  stop.setAttribute('data-testid', 'stop-button');
  app.window.document.body.appendChild(stop);
  await follow(app, s, NUDGE);
  assert.equal(s.scrolls.length, 0, 'no scroll while generating');
  stop.remove();
  await tick(200);
  assert.ok(s.scrolls.length > 0, 'scrolls once generation ends');
});

test('auto-scroll holds while ChatGPT’s new-layout Stop button is present (composer "Stop", no data-testid)', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const s = scrollable(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  const stop = addComposerStop(app);
  await follow(app, s, NUDGE);
  assert.equal(s.scrolls.length, 0, 'no scroll while the new-layout Stop is present');
  stop.remove();
  await tick(200);
  assert.ok(s.scrolls.length > 0, 'scrolls once the Stop button disappears');
});

test('auto-scroll holds for a localized Stop via its square stop icon (language-robust)', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const s = scrollable(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  const stop = addComposerStop(app, { label: 'עצור', icon: true }); // non-English label; the icon carries the signal
  await follow(app, s, NUDGE);
  assert.equal(s.scrolls.length, 0, 'held via the square stop icon, not the word "Stop"');
  stop.remove();
  await tick(200);
  assert.ok(s.scrolls.length > 0, 'follows again once it disappears');
});

test('auto-scroll: our own player’s Stop control and a "Close player and stop playback" label never count as generating', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const s = scrollable(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  // A Stop-labelled control inside our own player: excluded by the player guard.
  const ours = app.window.document.createElement('button');
  ours.setAttribute('aria-label', 'Stop');
  app.player().appendChild(ours);
  // The real idle composer (ProseMirror textbox + idle buttons), plus our close
  // label dropped into it (not an exact "Stop", no square glyph).
  const close = app.window.document.createElement('button');
  close.setAttribute('aria-label', 'Close player and stop playback');
  composerForm(app).append(close);
  await follow(app, s, NUDGE);
  assert.ok(s.scrolls.length > 0, 'no false generating signal: auto-scroll follows normally');
});

test('auto-scroll fails open: holds while the scroller keeps growing even without the stop control (RT fix 6)', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  let now = 5_000_000;
  app.window.Date.now = () => now;
  const s = scrollable(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  await follow(app, s, NUDGE); // establishes the baseline scrollHeight
  s.scrolls.length = 0;
  // The reply streams in: scrollHeight grows between polls -> treated as generating
  s.state.scrollHeight += 400;
  now += 120;
  await tick(150);
  s.state.scrollHeight += 400;
  now += 120;
  await tick(150);
  assert.equal(s.scrolls.length, 0, 'no scroll while the container is still growing');
  // Growth stops; after the hold window it follows again
  now += 2000;
  await tick(150);
  assert.ok(s.scrolls.length > 0, 'follows again once growth settles');
});

test('auto-scroll never scrolls while the audio is paused (RT fix 1)', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const s = scrollable(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  const audio = await follow(app, s, NUDGE);
  s.scrolls.length = 0;
  audio.pause();
  await tick(250);
  assert.equal(s.scrolls.length, 0, 'paused: no scroll');
  audio.play();
  await tick(200);
  assert.ok(s.scrolls.length > 0, 'resumes scrolling once playing again');
});

test('a small user scroll that leaves the sentence on screen suspends, then resumes after ~5 s (nudge)', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  let now = 6_000_000;
  app.window.Date.now = () => now;
  const s = scrollable(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  await follow(app, s, NUDGE);
  s.scrolls.length = 0;
  dispatchIn(app, s.reply, 'wheel'); // user nudge (sentence still visible)
  now += 2000;
  await tick(150);
  assert.equal(s.scrolls.length, 0, 'no auto-scroll at +2 s');
  assert.ok(!app.shown('.back-to-reading'), 'no chip for a nudge that is still on screen');
  now += 2900; // +4.9 s
  await tick(150);
  assert.equal(s.scrolls.length, 0, 'no auto-scroll at +4.9 s');
  now += 200; // +5.1 s
  await tick(150);
  assert.ok(s.scrolls.length > 0, 'resumes just after ~5 s');
});

test('a user scroll that takes the sentence off screen holds indefinitely and shows the chip', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  let now = 7_000_000;
  app.window.Date.now = () => now;
  const s = scrollable(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  await follow(app, s, NUDGE);
  s.state.rect = { ...OFFSCREEN };
  dispatchIn(app, s.reply, 'wheel');
  await tick(150); // a poll during the suspension promotes it to a hold (off screen)
  assert.ok(app.shown('.back-to-reading'), 'the chip is shown while off screen');
  s.scrolls.length = 0;
  now += 6000; // well past the 5 s nudge window
  await tick(150);
  assert.equal(s.scrolls.length, 0, 'stays put past 5 s (indefinite hold)');
  assert.ok(app.shown('.back-to-reading'), 'still held, chip still shown');
  // Clicking the chip brings the reading position back and hides the chip
  app.$('.back-to-reading').click();
  assert.ok(s.scrolls.length > 0, 'the chip scrolls back into view');
  assert.ok(!app.shown('.back-to-reading'), 'the chip hides after resuming');
});

test('scrolling the sentence back into the band releases the hold on its own', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  let now = 8_500_000;
  app.window.Date.now = () => now;
  const s = scrollable(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  await follow(app, s, NUDGE);
  s.state.rect = { ...OFFSCREEN };
  dispatchIn(app, s.reply, 'wheel'); // suspends; a poll during it forms the hold
  await tick(150);
  assert.ok(app.shown('.back-to-reading'), 'held + chip while off screen');
  // The user brings it back into the band; the suspension has also lapsed.
  now += 6000;
  s.state.rect = { ...IN_BAND };
  await tick(150);
  assert.ok(!app.shown('.back-to-reading'), 'chip gone once back in the band');
  // Proof the hold is actually released: the sentence drifts out of band again
  // (playback continues, no new user scroll) and following resumes on its own.
  s.scrolls.length = 0;
  s.state.rect = { ...NUDGE };
  await tick(200);
  assert.ok(s.scrolls.length > 0, 'following resumed after the hold was released');
});

test('our own scroll (its scroll event fires while in flight) does not suspend (RT fix 4/7)', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const s = scrollable(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  // follow() performs a scroll whose scroll event fires synchronously while our
  // own scroll is in flight — it must be ignored (not treated as a user scroll).
  await follow(app, s, NUDGE);
  // If that self-scroll had suspended us, the next poll (now off screen) would
  // hold and show the chip; instead we should keep following.
  s.state.rect = { ...OFFSCREEN };
  s.scrolls.length = 0;
  await tick(150);
  assert.ok(!app.shown('.back-to-reading'), 'our own scroll did not suspend');
  assert.ok(s.scrolls.length > 0, 'still following (scrolls toward the off-screen sentence)');
});

test('a scrollbar-drag scroll event (not ours) suspends and holds when off screen', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const s = scrollable(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  await follow(app, s, IN_BAND); // in band: no follow scroll, so nothing is in flight
  s.state.rect = { ...OFFSCREEN };
  s.scroller.dispatchEvent(new app.window.Event('scroll')); // a user scrollbar drag
  await tick(150);
  assert.ok(app.shown('.back-to-reading'), 'the scroll-event path suspended, then held off screen');
});

test('1.7.0 P3: a scroll off our in-flight path holds following; one on it is still treated as ours', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const s = scrollable(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  // Keep our follow scroll "in flight": record the scrollBy but fire no
  // scroll/scrollend, so autoScrolling stays true for the checks below.
  s.scroller.scrollBy = (o) => s.scrolls.push({ ...o });
  await follow(app, s, NUDGE); // below the band -> one follow scroll, now in flight
  assert.ok(s.scrolls.length > 0, 'a follow scroll is in flight');
  const target = s.scrolls[0].top; // our expected destination (from 0)

  // A scroll event that lands on our own path is ignored (our animation).
  s.scroller.scrollTop = target;
  s.scroller.dispatchEvent(new app.window.Event('scroll'));
  assert.equal(s.scrollTos.length, 0, 'a scroll on our expected path is treated as ours');

  // The page (or the user) jumps the view somewhere our animation never would:
  // that counts as theirs, so following holds (cancelAutoScroll runs).
  s.scroller.scrollTop = target + 400;
  s.scroller.dispatchEvent(new app.window.Event('scroll'));
  assert.ok(s.scrollTos.length > 0, 'an unexpected jump during our flight holds following');
});

test('P2-1: a layout shift during our glide re-aims instead of suspending following for 5 s', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const s = scrollable(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  s.scroller.scrollBy = (o) => s.scrolls.push({ ...o }); // keep our scroll in flight
  await follow(app, s, NUDGE);
  assert.ok(s.scrolls.length > 0, 'a follow scroll is in flight');
  const target = s.scrolls[0].top;
  // A layout shift (scroll anchoring, a late image): the scroller's content
  // height changes AND the view jumps off our path — not a user scroll. This
  // must not become a 5 s user-scroll suspend; the growth gate holds briefly
  // (~1.5 s) and then following re-aims. A mutation that routes this through
  // onUserScrollIntent would suspend for 5 s and never re-aim in that window.
  s.state.scrollHeight += 300;
  s.scroller.scrollTop = target + 400;
  s.scroller.dispatchEvent(new app.window.Event('scroll'));
  await tick(1800); // past the ~1.5 s growth hold, well inside a 5 s user suspend
  assert.ok(s.scrolls.length > 1, 'following re-aims after the layout shift settles (not suspended for 5 s)');
});

test('scroll keys suspend from the page but not from the player, composer or sidebar (RT fix 7)', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const doc = app.window.document;
  const s = scrollable(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  // The composer lives inside the scroller (as on ChatGPT), so only the editable
  // guard — not the scroller-scope guard — can keep its keys from suspending.
  const composer = doc.createElement('div');
  composer.setAttribute('contenteditable', 'true');
  s.scroller.appendChild(composer);
  const sidebar = doc.createElement('div'); // a different scroll region
  sidebar.style.overflowY = 'auto';
  Object.defineProperty(sidebar, 'scrollHeight', { value: 2000 });
  Object.defineProperty(sidebar, 'clientHeight', { value: 100 });
  doc.body.appendChild(sidebar);
  await follow(app, s, NUDGE);
  s.state.rect = { ...OFFSCREEN };
  const down = (el) => el.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  // keys in the composer / player / sidebar are ignored -> following continues (no hold/chip)
  down(composer);
  down(app.$('.play-pause-button'));
  down(sidebar);
  await tick(150);
  assert.ok(!app.shown('.back-to-reading'), 'keys in composer/player/sidebar do not suspend');
  // a page-level scroll key suspends -> off screen -> hold + chip
  down(doc.body);
  await tick(150);
  assert.ok(app.shown('.back-to-reading'), 'a page scroll key suspends');
});

test('a touch inside the scroller suspends following', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const s = scrollable(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  await follow(app, s, NUDGE);
  s.state.rect = { ...OFFSCREEN };
  dispatchIn(app, s.reply, 'touchstart');
  await tick(150);
  assert.ok(app.shown('.back-to-reading'), 'touch in the scroller suspended, then held off screen');
});

test('a pointer held down outside the player holds following until released (RT fix 3)', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const s = scrollable(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  await follow(app, s, IN_BAND);
  s.scrolls.length = 0;
  s.reply.dispatchEvent(new app.window.MouseEvent('pointerdown', { bubbles: true, button: 0 })); // primary, outside the player
  s.state.rect = { ...NUDGE };
  await tick(250);
  assert.equal(s.scrolls.length, 0, 'no scroll while a pointer is held down (drag)');
  s.reply.dispatchEvent(new app.window.MouseEvent('pointerup', { bubbles: true, button: 0 }));
  await tick(200);
  assert.ok(s.scrolls.length > 0, 'follows again once the pointer is released');
});

test('a live selection in the scroller holds following; a stale one does not (RT fix 2 follow-up)', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  let now = 9_000_000;
  app.window.Date.now = () => now;
  const s = scrollable(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  await follow(app, s, IN_BAND);
  s.scrolls.length = 0;
  const node = s.reply.querySelector('p').firstChild;
  app.window.getSelection = () => ({ isCollapsed: false, rangeCount: 1, anchorNode: node });
  app.window.document.dispatchEvent(new app.window.Event('selectionchange')); // live now
  s.state.rect = { ...NUDGE };
  await tick(250);
  assert.equal(s.scrolls.length, 0, 'a live selection holds following');
  now += 3000; // the selection is now stale (> ~2 s since it changed)
  await tick(200);
  assert.ok(s.scrolls.length > 0, 'a stale selection no longer blocks — following resumes');
});

test('the Back to reading chip resumes even with a selection present', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const s = scrollable(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  await follow(app, s, NUDGE);
  s.state.rect = { ...OFFSCREEN };
  dispatchIn(app, s.reply, 'wheel');
  await tick(150);
  assert.ok(app.shown('.back-to-reading'), 'held + chip');
  // A live selection is present (would otherwise hold following)
  const node = s.reply.querySelector('p').firstChild;
  app.window.getSelection = () => ({ isCollapsed: false, rangeCount: 1, anchorNode: node });
  app.window.document.dispatchEvent(new app.window.Event('selectionchange'));
  s.scrolls.length = 0;
  app.$('.back-to-reading').click();
  assert.ok(s.scrolls.length > 0, 'the chip scrolls back despite the selection');
  assert.ok(!app.shown('.back-to-reading'), 'chip hidden after resuming');
});

test('the chip replaces the tip line (one compact pill) and hands focus back when hidden', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const s = scrollable(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  await follow(app, s, NUDGE);
  s.state.rect = { ...OFFSCREEN };
  dispatchIn(app, s.reply, 'wheel');
  await tick(150);
  assert.ok(app.shown('.back-to-reading'), 'chip shown');
  assert.ok(app.player().classList.contains('ra-chip'), 'the player is in chip mode (tip line hidden via CSS)');
  app.$('.back-to-reading').focus();
  app.$('.back-to-reading').click();
  assert.equal(app.window.document.activeElement, app.$('.play-pause-button'), 'focus handed back into the player, not lost to the page');
  assert.ok(!app.player().classList.contains('ra-chip'), 'chip mode cleared after resuming');
});

test('the comfort band is inset by a sticky composer overlapping the scroller (RT fix 10)', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const s = scrollable(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  // A sticky composer covers the bottom 100px: usable view becomes 0..500.
  const composer = app.window.document.createElement('div');
  composer.style.position = 'sticky';
  composer.getBoundingClientRect = () => ({ top: 500, bottom: 600, left: 0, right: 800, width: 800, height: 100 });
  s.state.elFromPoint = composer;
  // A sentence at 450..470 is inside the FULL-view band (120..480) but below the
  // composer-inset band (100..400), so it must still be followed.
  await follow(app, s, { top: 450, bottom: 470, height: 20, left: 10, right: 110, width: 100 });
  assert.ok(s.scrolls.length > 0, 'scrolls because the composer-inset band excludes the sentence');
});

test('the chip unfolds for one tip interval, then the pill folds; hover unfolds and shows it again (owner 2026-12-07)', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  let now = 10_000_000;
  app.window.Date.now = () => now;
  const s = scrollable(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  await follow(app, s, NUDGE);
  s.state.rect = { ...OFFSCREEN };
  dispatchIn(app, s.reply, 'wheel');
  await tick(150);
  assert.ok(app.shown('.back-to-reading') && !app.player().classList.contains('mini'), 'chip shown, pill unfolded when it appears');
  // Past the tip interval, the pill folds as usual (the chip is hidden by .mini)
  now += 6500;
  await tick(1700); // let the idle-collapse timer fire
  assert.ok(app.player().classList.contains('mini'), 'the pill folds after the tip interval');
  // Hovering unfolds it and shows the chip again
  app.player().dispatchEvent(new app.window.Event('pointerenter'));
  await tick();
  assert.ok(!app.player().classList.contains('mini'), 'hover unfolds the pill');
  assert.ok(app.shown('.back-to-reading'), 'the chip is shown again when unfolded');
});

test('the live region announces "Following paused" when the chip appears, and restores the status when it hides', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const s = scrollable(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  await follow(app, s, NUDGE);
  s.state.rect = { ...OFFSCREEN };
  dispatchIn(app, s.reply, 'wheel');
  await tick(150);
  assert.equal(app.$('#chatgpt-ra-playback-status').textContent, 'Following paused', 'announced on the chip');
  app.$('.back-to-reading').click();
  assert.match(app.$('#chatgpt-ra-playback-status').textContent, /playing|paused/i, 'normal status restored when the chip hides');
});

test('a scroll made while the clip is still downloading is remembered: the map arriving never jumps the page', async (t) => {
  for (const scrolled of [true, false]) {
    const app = await loadPlayer();
    t.after(app.close); // also on failure, so open timers never keep the run alive
    const s = scrollable(app, '<p>Tea began in ancient China. It spread west much later.</p>');
    s.state.rect = { ...OFFSCREEN };
    s.button.click();
    const audio = await app.loadClip('ra-1', { duration: 4 });
    audio.currentTime = 0;
    await tick(150); // playing, no sentence map yet (no pauses)
    if (scrolled) dispatchIn(app, s.turn, 'wheel');
    await app.send('PAUSES', 'ra-1', { pauses: [[1.9, 2.3]] });
    await tick(250);
    const chip = app.$('.back-to-reading').style.display !== 'none';
    if (scrolled) {
      assert.equal(s.scrolls.length, 0, 'held: no jump back to the sentence');
      assert.ok(chip, 'Back to reading offered instead');
    } else {
      assert.ok(s.scrolls.length > 0, 'no earlier scroll: it follows as usual');
    }
  }
});

test('the Back to reading chip sits after play/pause in the tab order, not after Close', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  scrollable(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  const chip = app.$('.back-to-reading');
  const play = app.$('.play-ring');
  const close = app.$('.close-button');
  // DOM order governs the tab order: play/pause group, then the chip, then the rest
  assert.ok(play.compareDocumentPosition(chip) & app.window.Node.DOCUMENT_POSITION_FOLLOWING, 'chip comes after play/pause');
  assert.ok(chip.compareDocumentPosition(close) & app.window.Node.DOCUMENT_POSITION_FOLLOWING, 'chip comes before Close');
});

test('a missed pointer release does not wedge following off (pointermove with no buttons clears it)', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const s = scrollable(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  await follow(app, s, IN_BAND);
  s.scrolls.length = 0;
  s.reply.dispatchEvent(new app.window.MouseEvent('pointerdown', { bubbles: true, button: 0 }));
  s.state.rect = { ...NUDGE };
  await tick(200);
  assert.equal(s.scrolls.length, 0, 'held while the button is down');
  // The pointerup was missed; a move with no buttons down clears the stuck flag
  s.reply.dispatchEvent(new app.window.MouseEvent('pointermove', { bubbles: true, buttons: 0 }));
  await tick(200);
  assert.ok(s.scrolls.length > 0, 'following resumes after the flag is cleared');
});

// ---- PAUSES_PARTIAL: provisional pauses while the clip streams (PR 1) ----
// These bind a streaming element (dataset.streaming === 'true'), the state the
// clip is actually in while partials arrive.

test('PAUSES_PARTIAL: ±10s skips snap to provisional pauses while streaming, and the final PAUSES replaces them', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const audio = await streamClip(app, 'ra-1', { duration: 60 });
  // While streaming (no final PAUSES yet), a partial supplies a pause near 18s
  await app.send('PAUSES_PARTIAL', 'ra-1', { to: 20, pauses: [[18.2, 18.6]] });
  audio.currentTime = 30;
  await app.command('rewind');
  assert.ok(Math.abs(audio.currentTime - 18.55) < 0.01, `snapped to the provisional phrase start: ${audio.currentTime}`);

  // The final PAUSES (a different pause) replaces the provisional ones
  await app.send('PAUSES', 'ra-1', { pauses: [[41.5, 42.3]] });
  audio.currentTime = 30;
  await app.command('forward');
  assert.ok(Math.abs(audio.currentTime - 42.25) < 0.01, `snapped to the final phrase start: ${audio.currentTime}`);
  // ...and the old provisional pause is gone: a rewind near 18s no longer snaps
  audio.currentTime = 30;
  await app.command('rewind');
  assert.equal(audio.currentTime, 20, 'the provisional pause was replaced, so this is an exact 10 s move');
});

test('PAUSES_PARTIAL for another request is ignored', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const audio = await streamClip(app, 'ra-1', { duration: 60 });
  await app.send('PAUSES_PARTIAL', 'ra-other', { to: 20, pauses: [[18.2, 18.6]] });
  audio.currentTime = 30;
  await app.command('rewind');
  assert.equal(audio.currentTime, 20, "another request's partial must not affect this clip");
});

test('PAUSES_PARTIAL that goes backwards, is non-numeric, or ends past `to` is ignored/clamped', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const audio = await streamClip(app, 'ra-1', { duration: 60 });
  await app.send('PAUSES_PARTIAL', 'ra-1', { to: 20, pauses: [[18.2, 18.6]] }); // accepted
  await app.send('PAUSES_PARTIAL', 'ra-1', { to: 10, pauses: [[41.5, 42.3]] }); // to went backwards: ignored
  await app.send('PAUSES_PARTIAL', 'ra-1', { to: 'x', pauses: [[50.0, 50.5]] }); // non-numeric: ignored
  // `to` advances, but a pause ending after it (impossible honestly) is dropped
  await app.send('PAUSES_PARTIAL', 'ra-1', { to: 25, pauses: [[26.0, 26.5]] });

  audio.currentTime = 30;
  await app.command('rewind');
  assert.ok(Math.abs(audio.currentTime - 18.55) < 0.01, 'the first (valid) partial was accepted');
  audio.currentTime = 36;
  await app.command('rewind'); // target 26: only snaps if the out-of-range pause was (wrongly) kept
  assert.equal(audio.currentTime, 26, 'a pause ending past `to` was dropped, so this is an exact 10 s move');
  audio.currentTime = 30;
  await app.command('forward');
  assert.equal(audio.currentTime, 40, 'the stale/forged pauses near 42/50 were never merged in');
});

test('PAUSES_PARTIAL: `to` past the (lagging) streamed duration is kept; an absurd `to` is ignored without advancing', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  // While streaming, audio.duration is the buffered end and lags the decoder,
  // so a `to` ahead of it is normal and its pauses must NOT be dropped.
  const audio = await streamClip(app, 'ra-1', { duration: 10 });
  await app.send('PAUSES_PARTIAL', 'ra-1', { to: 12, pauses: [[11.2, 11.6]] });
  audio.currentTime = 20;
  await app.command('rewind'); // target 10, snaps to 11.55 only if the pause was kept
  assert.ok(Math.abs(audio.currentTime - 11.55) < 0.01, `a pause past the lagging duration is kept: ${audio.currentTime}`);

  // An absurd `to` (well past the whole clip) is a forged message: ignored, and
  // it must NOT advance lastPartialTo, so a later honest partial still lands.
  await app.send('PAUSES_PARTIAL', 'ra-1', { to: 1e12, pauses: [[30.0, 30.4]] });
  await app.send('PAUSES_PARTIAL', 'ra-1', { to: 13, pauses: [[12.2, 12.6]] });
  audio.currentTime = 22.5;
  await app.command('rewind'); // target 12.5, snaps to 12.55: the honest partial after the absurd was accepted
  assert.ok(Math.abs(audio.currentTime - 12.55) < 0.01, `the honest partial after an absurd one was accepted: ${audio.currentTime}`);
  audio.currentTime = 40;
  await app.command('rewind'); // target 30: the absurd pause at 30.35 must not be reachable
  assert.equal(audio.currentTime, 30, 'the absurd message was ignored entirely');
});

test('PAUSES_PARTIAL after the final PAUSES is ignored (final wins)', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const audio = await streamClip(app, 'ra-1', { duration: 60 });
  await app.send('PAUSES', 'ra-1', { pauses: [[41.5, 42.3]] }); // final arrives
  await app.send('PAUSES_PARTIAL', 'ra-1', { to: 99, pauses: [[18.2, 18.6]] }); // a late partial
  audio.currentTime = 30;
  await app.command('rewind'); // target 20: must not snap to the late partial's 18.55
  assert.equal(audio.currentTime, 20, 'once pausesKnown, the final list wins and late partials are ignored');
});

test('PAUSES_PARTIAL: provisional pauses accumulate across posts (delta-merged)', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const audio = await streamClip(app, 'ra-1', { duration: 60 });
  // Each post carries only the pauses closed since the last one; the player
  // must keep the earlier ones, not replace them.
  await app.send('PAUSES_PARTIAL', 'ra-1', { to: 15, pauses: [[12.2, 12.6]] });
  await app.send('PAUSES_PARTIAL', 'ra-1', { to: 30, pauses: [[18.2, 18.6]] });
  audio.currentTime = 24;
  await app.command('rewind');
  assert.ok(Math.abs(audio.currentTime - 12.55) < 0.01, `the earlier provisional pause is still there: ${audio.currentTime}`);
  audio.currentTime = 30;
  await app.command('rewind');
  assert.ok(Math.abs(audio.currentTime - 18.55) < 0.01, `the later provisional pause is there too: ${audio.currentTime}`);
});

test('PAUSES_PARTIAL: provisional pauses are cleared when a new clip starts', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  await streamClip(app, 'ra-1', { duration: 60 });
  await app.send('PAUSES_PARTIAL', 'ra-1', { to: 20, pauses: [[18.2, 18.6]] });
  // A new read-aloud: INTERCEPTED resets the player (resetToInitialState)
  const audio2 = await streamClip(app, 'ra-2', { duration: 60 });
  audio2.currentTime = 30;
  await app.command('rewind');
  assert.equal(audio2.currentTime, 20, "clip 1's provisional pauses must not leak into clip 2");
  // ...and a lower `to` is now accepted again (lastPartialTo was reset)
  await app.send('PAUSES_PARTIAL', 'ra-2', { to: 19, pauses: [[18.2, 18.6]] });
  audio2.currentTime = 30;
  await app.command('rewind');
  assert.ok(Math.abs(audio2.currentTime - 18.55) < 0.01, 'the new clip accepts its own partials');
});

// ---- The Back to reading shortcut ----

// Follows a clip, scrolls the sentence off screen as the user would, and returns
// the scroller with its scroll log cleared.
async function scrolledAway(app) {
  const s = scrollable(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  const audio = await follow(app, s, NUDGE);
  s.state.rect = { ...OFFSCREEN };
  dispatchIn(app, s.reply, 'wheel');
  await tick(150);
  s.scrolls.length = 0;
  return { s, audio };
}

test('back-to-reading shortcut: scrolls to the spoken sentence and hides the chip, without touching playback', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { s, audio } = await scrolledAway(app);
  assert.ok(app.shown('.back-to-reading'), 'chip shown');
  const time = audio.currentTime;
  assert.equal(await app.command('back-to-reading'), true);
  assert.equal(s.scrolls.length, 1, 'scrolled back once');
  assert.ok(!app.shown('.back-to-reading'), 'chip hidden');
  assert.equal(audio.paused, false, 'still playing');
  assert.equal(audio.currentTime, time, 'same position');
});

test('back-to-reading shortcut: works after the chip has folded away with the player', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  let now = 10_000_000;
  app.window.Date.now = () => now;
  const { s } = await scrolledAway(app);
  now += 6500;
  await tick(1700); // let the idle-collapse timer fire
  assert.ok(app.player().classList.contains('mini'), 'folded');
  assert.equal(await app.command('back-to-reading'), true);
  assert.equal(s.scrolls.length, 1, 'scrolled back from the folded player');
});

test('back-to-reading shortcut: works while paused with no chip, and stays paused', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const s = scrollable(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  const audio = await follow(app, s, IN_BAND);
  audio.pause();
  await tick(150);
  s.state.rect = { ...OFFSCREEN };
  await tick(150);
  assert.ok(!app.shown('.back-to-reading'), 'the chip never appeared');
  s.scrolls.length = 0;
  assert.equal(await app.command('back-to-reading'), true);
  assert.equal(s.scrolls.length, 1, 'scrolled to the sentence');
  assert.equal(audio.paused, true, 'still paused');
});

test('back-to-reading shortcut: a loading clip claims it without queueing a pause', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-1', { fromClick: true });
  assert.equal(await app.command('back-to-reading'), true, 'claimed');
  const audio = app.addAudio('ra-1');
  await app.send('SYNTHESIZE_REQUEST_COMPLETED', 'ra-1');
  await tick(150);
  assert.equal(audio.paused, false, 'the clip still starts playing');
});

// ChatGPT removes far-off replies from the page and puts them back when their
// place is scrolled near (seen live 2026-12-23), sometimes at a shifted position.
// The sentence sits at content position `state.at`; the reply is mounted only
// while the view is within one screen of it.
async function virtualized(app, { shift = 0, returns = true } = {}) {
  const s = scrollable(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  const v = { at: 900, returns };
  s.state.scrollHeight = 12000;
  s.state.rectFor = () => {
    const top = v.at - s.scroller.scrollTop;
    return { top, bottom: top + 30, height: 30, left: 10, right: 110, width: 100 };
  };
  const place = () => {
    const near = v.returns && Math.abs(v.at - 200 - s.scroller.scrollTop) <= 600;
    if (near && !s.reply.isConnected) s.turn.prepend(s.reply);
    else if (!near) s.reply.remove();
  };
  s.scroller.scrollBy = (o) => {
    s.scrolls.push({ ...o });
    s.scroller.scrollTop = Math.max(0, Math.min(11400, s.scroller.scrollTop + o.top));
    setTimeout(place, 20);
    s.scroller.dispatchEvent(new app.window.Event('scroll'));
    queueMicrotask(() => s.scroller.dispatchEvent(new app.window.Event('scrollend')));
  };
  s.scroller.scrollTop = 700;
  const audio = await follow(app, s);
  // The user goes far down the chat, and ChatGPT drops the reply
  dispatchIn(app, s.reply, 'wheel');
  s.scroller.scrollTop = 8000;
  await tick(150);
  v.at += shift;
  v.returns = returns;
  s.reply.remove();
  await tick(150);
  s.scrolls.length = 0;
  const inView = () => s.reply.isConnected && s.state.rectFor().top >= 0 && s.state.rectFor().top < 600;
  return { s, v, audio, inView };
}

test('back-to-reading: brings back a reply that ChatGPT removed from the page, then lands on the sentence', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { audio, inView } = await virtualized(app);
  assert.ok(!inView(), 'gone');
  assert.equal(await app.command('back-to-reading'), true);
  await tick(700);
  assert.ok(inView(), 'the sentence is back on screen');
  assert.ok(!app.shown('.back-to-reading'), 'chip hidden after returning');
  assert.equal(audio.paused, false, 'playback untouched');
});

test('back-to-reading: finds the removed reply when the page layout shifted meanwhile', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { inView } = await virtualized(app, { shift: 1500 });
  await app.command('back-to-reading');
  await tick(3500);
  assert.ok(inView(), 'found by searching around the remembered place');
});

test('back-to-reading: works for a removed reply while paused', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { audio, inView } = await virtualized(app);
  audio.pause();
  await tick(150);
  await app.command('back-to-reading');
  await tick(700);
  assert.ok(inView(), 'returned');
  assert.equal(audio.paused, true, 'still paused');
});

test('back-to-reading: puts the user back where they were when the reply never returns', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { s } = await virtualized(app, { returns: false });
  await app.command('back-to-reading');
  await tick(150);
  assert.notEqual(s.scroller.scrollTop, 8000, 'searching');
  await tick(6500);
  assert.equal(s.scroller.scrollTop, 8000, 'restored');
});

test('back-to-reading: a user scroll stops the search at once', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { s } = await virtualized(app, { returns: false });
  await app.command('back-to-reading');
  await tick(150);
  dispatchIn(app, s.scroller, 'wheel');
  const count = s.scrolls.length;
  await tick(1200);
  assert.equal(s.scrolls.length, count, 'no more scrolling');
});

test('back-to-reading: the chip stays available while the reply is removed, and works from there', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { inView } = await virtualized(app);
  assert.ok(app.shown('.back-to-reading'), 'still offered with the reply gone');
  app.$('.back-to-reading').click();
  await tick(700);
  assert.ok(inView(), 'returned by the chip');
});

test('back-to-reading: re-aims when ChatGPT restores messages above and pushes the sentence away', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const s = scrollable(app, '<p>Tea began in ancient China. It spread west much later.</p>');
  let at = 5000;
  s.state.scrollHeight = 12000;
  s.state.rectFor = () => {
    const top = at - s.scroller.scrollTop;
    return { top, bottom: top + 30, height: 30, left: 10, right: 110, width: 100 };
  };
  let shifted = false;
  s.scroller.scrollBy = (o) => {
    s.scrolls.push({ ...o });
    s.scroller.scrollTop += o.top;
    s.scroller.dispatchEvent(new app.window.Event('scroll'));
    if (shifted) return;
    shifted = true;
    setTimeout(() => {
      at += 2100; // older messages came back above the reply
      s.state.scrollHeight += 3400;
      s.scroller.scrollTop += 60;
      s.scroller.dispatchEvent(new app.window.Event('scroll'));
    }, 90);
  };
  s.scroller.scrollTop = 4800;
  await follow(app, s);
  dispatchIn(app, s.reply, 'wheel');
  s.scroller.scrollTop = 9000;
  await tick(150);
  assert.equal(s.scrolls.length, 0, 'the first scroll is the return itself');
  await app.command('back-to-reading');
  await tick(800);
  assert.ok(shifted);
  const { top } = s.state.rectFor();
  assert.ok(top >= 0 && top < 600, `the sentence is on screen after the shift: ${top}`);
  assert.ok(!app.shown('.back-to-reading'), 'not put on hold by the page’s own shift');
  // Once settled, a user scroll holds as usual
  dispatchIn(app, s.reply, 'wheel');
  s.scroller.scrollTop = 1000;
  await tick(150);
  const count = s.scrolls.length;
  await tick(600);
  assert.equal(s.scrolls.length, count, 'the user is not pulled back');
  assert.ok(app.shown('.back-to-reading'));
});

test('back-to-reading: does nothing after switching to another chat', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { s } = await virtualized(app);
  app.window.history.pushState({}, '', '/c/another-chat');
  await tick(150);
  assert.ok(!app.shown('.back-to-reading'), 'no chip in the other chat');
  assert.equal(await app.command('back-to-reading'), true, 'still this tab’s clip');
  await tick(500);
  assert.equal(s.scrolls.length, 0, 'the other chat is not scrolled');
});

test('back-to-reading shortcut: with Follow along off it does nothing', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { s, audio } = await scrolledAway(app);
  app.$('.follow-button').click();
  assert.equal(await app.command('back-to-reading'), true);
  assert.equal(s.scrolls.length, 0, 'no scroll');
  assert.equal(audio.paused, false);
});

test('back-to-reading tip: rotates in with its keys only when there is a sentence to return to', async (t) => {
  // On the test's clock (RT-107). This test used to rotate on real 20 ms
  // timers and pass only when enough rotations fitted into the 100 ms before
  // the opened player takes focus (the tips hold still while focus is inside
  // it), so it failed on a busy machine. Focus is now moved out, as it is for
  // someone reading the tips, and the rotations are counted.
  const setup = async (followable) => {
    const app = await loadTimed({ storage: { 'chatgpt-read-aloud-controls:coach': '1' } });
    t.after(app.close);
    app.window.chrome.runtime.sendMessage = async () => ({ 'back-to-reading': 'Alt+Shift+H' });
    let rotations = 0;
    const setIntervalReal = app.window.setInterval.bind(app.window);
    app.window.setInterval = (fn, ms) => setIntervalReal(ms === 6000 ? () => (rotations++, fn()) : fn, ms);
    if (followable) await follow(app, scrollable(app, '<p>Tea began in ancient China. It spread west much later.</p>'), IN_BAND);
    else await app.loadClip();
    await tick(200); // the opened player has taken focus by now
    app.window.document.activeElement?.blur();
    assert.ok(!app.$('#custom-chatgpt-audio-player').matches(':focus-within'), 'focus is outside the player');
    const seen = [];
    const before = rotations;
    for (let i = 0; i < 8; i++) {
      await tick(6000);
      seen.push(app.$('.tip').textContent);
    }
    assert.equal(rotations - before, 8, 'eight rotations, one every 6 s');
    assert.ok(seen.includes('⏮︎⏯︎⏭︎Media keys work too'), 'the tips went round');
    return seen;
  };
  assert.ok((await setup(true)).includes('AltShiftHBack to reading'), 'tip shown with Follow along available');
  assert.ok(!(await setup(false)).includes('AltShiftHBack to reading'), 'not advertised when it would do nothing');
});

test('manifest: every shortcut has a localized name, and at most four suggest a key (Chrome’s limit)', () => {
  const read = (path) => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'));
  const { commands } = read('manifest.json');
  assert.deepEqual(commands['back-to-reading']?.suggested_key, { default: 'Alt+Shift+H', mac: 'MacCtrl+Shift+H' });
  assert.ok(Object.values(commands).filter((c) => c.suggested_key).length <= 4);
  for (const lang of readdirSync(new URL('../_locales/', import.meta.url))) {
    const messages = read(`_locales/${lang}/messages.json`);
    for (const { description } of Object.values(commands)) {
      assert.ok(messages[description.replace(/^__MSG_|__$/g, '')]?.message, `${lang}: ${description}`);
    }
  }
});

// ---- Honest failures: buffering, a request that never answers, failure copy ----

const tipText = (app) => app.$('.tip').textContent;
const statusText = (app) => app.$('#chatgpt-ra-playback-status').textContent;
const BUFFERING = /^Buffering/;
const STOPPED_ARRIVING = /stopped arriving/;
const STILL_WAITING = /Still waiting for ChatGPT/;

test('RT-97: starved playback shows and announces "Buffering…" once, and clears it when playback resumes', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const audio = await streamClip(app);
  setBuffered(audio, 12);
  audio.currentTime = 12; // caught up with the download
  const announced = [];
  new app.window.MutationObserver(() => announced.push(statusText(app))).observe(app.$('#chatgpt-ra-playback-status'), {
    childList: true, characterData: true, subtree: true,
  });
  fire(app, audio, 'waiting');
  await until(() => BUFFERING.test(tipText(app)), 'the Buffering label');
  assert.match(statusText(app), BUFFERING, 'announced in the polite status region');
  assert.ok(app.shown('.loading-spinner'), 'with the spinner');
  assert.ok(!app.player().classList.contains('mini'), 'unfolded, so it is seen');
  assert.ok(!app.shown('.error-message'), 'buffering is not an error');
  await tick(500); // several more polls, and repeated waiting events
  fire(app, audio, 'waiting');
  fire(app, audio, 'stalled');
  await tick(300);
  assert.equal(announced.filter((text) => BUFFERING.test(text)).length, 1, 'announced once, not on every poll');

  setBuffered(audio, 20); // more audio arrived and playback resumed
  fire(app, audio, 'playing');
  await until(() => !BUFFERING.test(tipText(app)), 'the label to clear');
  assert.doesNotMatch(statusText(app), BUFFERING);
  assert.match(statusText(app), /playing/, 'the normal status is back');
});

test('RT-97: audio that played on for a moment before running dry still shows "Buffering…"; a playhead moving on afterwards clears it', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const audio = await streamClip(app);
  setBuffered(audio, 12);
  audio.currentTime = 11.5;
  await tick(250); // polls see it playing at 11.5
  audio.currentTime = 12; // it plays to the end of what arrived, then starves
  fire(app, audio, 'waiting');
  await until(() => BUFFERING.test(tipText(app)), 'the Buffering label');
  setBuffered(audio, 12.6); // a little more arrived
  audio.currentTime = 12.3; // and it is playing again, though no "playing" event was seen
  await until(() => !BUFFERING.test(tipText(app)), 'the label to clear');
});

test('RT-97: no "Buffering…" while plenty is buffered, while paused, or for a blip', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const audio = await streamClip(app);
  setBuffered(audio, 60);
  audio.currentTime = 10; // 50 s ahead: a "waiting" here is a seek settling, not starvation
  fire(app, audio, 'waiting');
  await tick(600);
  assert.doesNotMatch(tipText(app), BUFFERING, 'plenty buffered');

  audio.currentTime = 60;
  audio.pause();
  fire(app, audio, 'waiting');
  await tick(600);
  assert.doesNotMatch(tipText(app), BUFFERING, 'paused');

  audio.play();
  fire(app, audio, 'waiting');
  fire(app, audio, 'playing'); // resumed straight away
  await tick(600);
  assert.doesNotMatch(tipText(app), BUFFERING, 'a blip shows nothing');
});

test('RT-97: after 20 s starved with no audio arriving, it says the audio stopped arriving (once), and recovers if it resumes', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const clock = jumpableClock(app);
  const audio = await streamClip(app);
  setBuffered(audio, 12);
  audio.currentTime = 12;
  fire(app, audio, 'waiting');
  await until(() => BUFFERING.test(tipText(app)), 'the Buffering label');
  clock.advance(15_000);
  await tick(300);
  assert.match(tipText(app), BUFFERING, 'still just buffering at 15 s');
  clock.advance(6_000);
  await until(() => STOPPED_ARRIVING.test(tipText(app)), 'the stopped-arriving message');
  assert.match(statusText(app), STOPPED_ARRIVING, 'announced');
  assert.ok(!app.shown('.error-message'), 'not an error: more audio may still come');
  assert.ok(!app.player().classList.contains('disabled'), 'the clip stays usable');
  await tick(400);
  assert.match(tipText(app), STOPPED_ARRIVING, 'and the message stays up');
  const lines = app.warnings.filter((w) => /audio stopped arriving/.test(w));
  assert.equal(lines.length, 1, 'one console line');
  assert.match(lines[0], /stage=playback cause=stalled after=\d+s/);

  // A little audio arrives, not yet enough to play on: back to Buffering
  setBuffered(audio, 12.3);
  await until(() => BUFFERING.test(tipText(app)), 'Buffering again once audio arrives');
  fire(app, audio, 'playing');
  await until(() => !BUFFERING.test(tipText(app)), 'cleared on resume');
});

test('RT-97: the 20 s count restarts whenever more audio arrives', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const clock = jumpableClock(app);
  const audio = await streamClip(app);
  setBuffered(audio, 12);
  audio.currentTime = 12;
  fire(app, audio, 'waiting');
  await until(() => BUFFERING.test(tipText(app)), 'the Buffering label');
  clock.advance(15_000);
  await tick(250);
  setBuffered(audio, 12.2); // a trickle: not enough to resume, but bytes are arriving
  await tick(250);
  clock.advance(15_000); // 30 s starved, but only 15 s since the last audio
  await tick(300);
  assert.match(tipText(app), BUFFERING);
  assert.doesNotMatch(tipText(app), STOPPED_ARRIVING);
});

test('RT-98: a request with no answer says "Still waiting for ChatGPT" after 18 s; a late clip still plays', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const clock = jumpableClock(app);
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-1', { fromClick: true });
  clock.advance(10_000);
  await tick(600);
  assert.doesNotMatch(tipText(app), STILL_WAITING, 'not yet at 10 s');
  clock.advance(9_000);
  await until(() => STILL_WAITING.test(tipText(app)), 'the still-waiting message');
  assert.match(statusText(app), STILL_WAITING, 'announced');
  assert.ok(app.shown('.loading-spinner'));
  assert.ok(!app.shown('.error-message'), 'waiting is not an error');
  assert.deepEqual(cancels(app), [], "ChatGPT's request is left alone");

  // The answer arrives late: it binds and plays like any clip
  clock.advance(120_000);
  await tick(600);
  const audio = app.addAudio('ra-1');
  await app.send('SYNTHESIZE_REQUEST_COMPLETED', 'ra-1');
  assert.ok(!app.player().classList.contains('disabled'));
  assert.equal(audio.paused, false);
  assert.doesNotMatch(tipText(app), STILL_WAITING, 'the message is gone once it plays');
  assert.equal(await app.command('rewind'), true);
});

test('RT-98: "Still waiting" is cleared by a failure, by Close, and by a newer read-aloud', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const clock = jumpableClock(app);
  const waiting = async (id) => {
    await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', id, { fromClick: true });
    clock.advance(19_000);
    await until(() => STILL_WAITING.test(tipText(app)), 'the still-waiting message');
  };
  await waiting('ra-1');
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-1', { reason: 'error' });
  assert.ok(app.shown('.error-message'));
  assert.doesNotMatch(statusText(app), STILL_WAITING);

  await waiting('ra-2');
  app.$('.close-button').click();
  assert.deepEqual(cancels(app), ['ra-2']);
  await tick(600);
  assert.doesNotMatch(tipText(app), STILL_WAITING);

  await waiting('ra-3');
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-4', { fromClick: true }); // a newer click
  assert.doesNotMatch(tipText(app), STILL_WAITING, 'the new request starts its own count');
  await tick(600);
  assert.doesNotMatch(tipText(app), STILL_WAITING);
});

test('RT-98: after 60 s with no answer Autoplay is no longer blocked, and a new reply is read', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const clicks = [];
  const a = addReplyWithId(app, 'a', { clicks });
  await primeAutoplay(app, a);
  const clock = jumpableClock(app);
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-2', { fromClick: false }); // a clip is loading...
  clock.advance(59_000);
  await tick(600);
  assert.equal(app.warnings.filter((w) => /no answer from ChatGPT/.test(w)).length, 0, 'not released before the limit');
  clock.advance(2_000); // ...and has had no answer for over a minute
  await until(() => app.warnings.some((w) => /no answer from ChatGPT/.test(w)), 'the release');
  assert.match(app.warnings.find((w) => /no answer from ChatGPT/.test(w)), /stage=request cause=no-response after=6\ds/);
  assert.match(tipText(app), STILL_WAITING, 'the player still says it is waiting');
  assert.ok(!cancels(app).includes('ra-2'), "ChatGPT's request is left alone");
  await generateReply(app, 'b', { clicks });
  await tick(1300);
  assert.deepEqual(clicks, ['read:a', 'read:b'], 'the new reply is read instead of queueing forever');
  await tick(600);
  assert.equal(app.warnings.filter((w) => /no answer from ChatGPT/.test(w)).length, 1, 'one console line');
});

test('RT-98: after 60 s with no answer the cross-tab auto-read lock is released', async (t) => {
  let released = false;
  const locks = {
    request: (name, _opts, cb) => Promise.resolve().then(() => cb({ name })).then(() => { released = true; }),
  };
  const app = await loadPlayer({ storage: PREFS_ON, locks });
  t.after(app.close);
  const clicks = [];
  const clock = jumpableClock(app);
  await generateReply(app, 'b', { clicks });
  await until(() => clicks.includes('read:b'), 'the auto-read click');
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-1', { fromClick: true }); // the request went out, and hangs
  await tick(400);
  assert.equal(released, false, 'held while the clip loads');
  clock.advance(61_000);
  await until(() => released, 'the lock release');
});

test('RT-100: offline and HTTP 429 have their own copy; any other reason code gets the general one', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const copyFor = async (id, extra) => {
    await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', id, { fromClick: true });
    await app.send('SYNTHESIZE_REQUEST_FAILED', id, extra);
    assert.ok(app.shown('.error-message'));
    return app.$('.error-text').textContent;
  };
  const general = await copyFor('ra-1', { reason: 'error' });
  assert.match(general, /Couldn't load the audio\. Try Read aloud again\./);
  const offline = await copyFor('ra-2', { reason: 'offline' });
  assert.match(offline, /offline/i);
  const limited = await copyFor('ra-3', { reason: 'rate-limited' });
  assert.match(limited, /limiting|too many/i);
  assert.equal(new Set([general, offline, limited]).size, 3, 'three different sentences');
  assert.equal(await copyFor('ra-4', { reason: 'empty' }), general, 'an empty clip can simply be tried again');
  assert.equal(await copyFor('ra-5', {}), general, 'no reason: the general copy');
});

test('RT-100: nothing a page puts in a failure message reaches the player', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const hostile = '<img src=x onerror=alert(1)> conversation "Secret title"';
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-1', { fromClick: true });
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-1', { reason: hostile, error: hostile, buffered: hostile, statusCode: hostile });
  assert.ok(app.shown('.error-message'));
  assert.equal(app.$('.error-text').textContent, "Couldn't load the audio. Try Read aloud again.");
  assert.doesNotMatch(app.player().innerHTML, /Secret|onerror/);
  assert.equal(app.player().querySelectorAll('img').length, 0);
  assert.ok(!app.warnings.some((w) => /Secret|onerror/.test(w)), 'nor the console');
});

test('RT-100: the new failure and waiting copy is translated and escaped like every other label', async (t) => {
  const app = await loadPlayer({ getMessage: (key) => `«${key}» "<b>&'` });
  t.after(app.close);
  const clock = jumpableClock(app);
  const seen = [];
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-1', { fromClick: true });
  clock.advance(19_000);
  await until(() => tipText(app).includes('«pStillWaiting»'), 'pStillWaiting');
  for (const [id, reason, key] of [['ra-1', 'offline', 'pOffline'], ['ra-2', 'rate-limited', 'pRateLimited']]) {
    await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', id, { fromClick: true });
    await app.send('SYNTHESIZE_REQUEST_FAILED', id, { reason });
    seen.push([key, app.$('.error-text').textContent]);
  }
  let audio = await streamClip(app, 'ra-3');
  setBuffered(audio, 5);
  audio.currentTime = 5;
  fire(app, audio, 'waiting');
  await until(() => tipText(app).includes('«pBuffering»'), 'pBuffering');
  clock.advance(21_000);
  await until(() => tipText(app).includes('«pStalled»'), 'pStalled');
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-3', { reason: 'error', buffered: true });
  seen.push(['pCutShort', app.$('.error-text').textContent]);
  audio = await app.loadClip('ra-4');
  failWith(audio);
  seen.push(['pClipUnplayable', app.$('.error-text').textContent]);
  for (const [key, text] of seen) assert.ok(text.includes(`«${key}»`), `${key}: got ${text}`);
  assert.equal(app.player().querySelectorAll('b').length, 0, 'inserted as text');
});

// ---- Try again: press ChatGPT's own Read aloud for the reply that failed ----

// Shown: neither it nor anything it sits in is display:none or hidden
const visible = (app, selector) => {
  let element = app.$(selector);
  if (!element) return false;
  for (; element && element !== app.window.document.body; element = element.parentElement) {
    if (element.style.display === 'none' || element.hidden) return false;
  }
  return true;
};
const RETRY = '.error-message .retry-button';
const NOTICE_RETRY = '.loading-indicator .retry-button';
const FULL_COPY = "Couldn't load the audio. Try Read aloud again.";
const SHORT_COPY = "Couldn't load the audio.";

// The user presses a reply's Read aloud (through its menu, if it lives there),
// ChatGPT asks for the audio, and the request fails
async function failedClip(app, reply, { requestId = 'ra-1', reason = 'error', fromClick = true } = {}) {
  reply.trigger.click();
  app.window.document.querySelector('[role="menuitem"]')?.click();
  reply.clicks.length = 0; // count only what Try again presses
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', requestId, { fromClick });
  await app.send('SYNTHESIZE_REQUEST_FAILED', requestId, { reason });
}

test('Try again: a failed load offers a button that presses ChatGPT’s own Read aloud for that reply, once', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const clicks = [];
  addReplyWithId(app, 'm1', { clicks });
  const reply = addReplyWithId(app, 'm2', { clicks });
  addReplyWithId(app, 'm3', { clicks });
  await failedClip(app, reply);
  assert.ok(visible(app, RETRY), 'the button is offered');
  assert.equal(app.$(RETRY).textContent, 'Try again');
  assert.equal(app.$('.error-text').textContent, SHORT_COPY, 'the sentence does not repeat the button');

  app.$(RETRY).click();
  app.$(RETRY).click(); // a double click
  await tick(250);
  assert.deepEqual(clicks, ['read:m2'], 'that reply’s own control, pressed once');
  assert.equal(app.$(RETRY).getAttribute('aria-disabled'), 'true', 'busy while ChatGPT starts it');

  // ChatGPT answers the press with a new request: the error gives way to loading
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-2', { fromClick: true });
  assert.ok(!app.shown('.error-message'));
  assert.ok(!visible(app, RETRY));
  assert.ok(app.shown('.loading-spinner'));
  await tick(ADVANCE_TIMEOUT + 300);
  assert.deepEqual(clicks, ['read:m2'], 'nothing is pressed again later');
  assert.ok(!app.shown('.error-message'), 'and the new clip is left alone');
  // The player itself sends nothing but its usual messages to the interceptor
  assert.deepEqual([...new Set(app.posted.map((m) => m.type))].filter((type) => !type.startsWith('SYNTHESIZE_')), []);
});

test('Try again: the other failure sentences get the button too, each without the repeated instruction', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const reply = addReplyWithId(app, 'm1');
  for (const [reason, short] of [['offline', "You're offline."], ['rate-limited', 'ChatGPT is limiting requests right now. Wait a moment.']]) {
    await failedClip(app, reply, { requestId: `ra-${reason}`, reason });
    assert.ok(visible(app, RETRY), reason);
    assert.equal(app.$('.error-text').textContent, short);
  }
  // A download that broke off, once the buffered audio has played out
  reply.trigger.click();
  const audio = await streamClip(app, 'ra-cut');
  setBuffered(audio, 5);
  audio.currentTime = 5;
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-cut', { reason: 'error', buffered: true });
  assert.ok(visible(app, RETRY), 'cut short');
  assert.equal(app.$('.error-text').textContent, "The rest of the audio didn't load.");
});

test('Try again: not offered when ChatGPT’s control for that reply cannot be found', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const expectNoButton = (why) => {
    assert.ok(app.shown('.error-message'), why);
    assert.ok(!visible(app, RETRY), `${why}: no button`);
    assert.equal(app.$('.error-text').textContent, FULL_COPY, `${why}: the sentence says what to do`);
  };
  const reply = addReplyWithId(app, 'm1');
  await failedClip(app, reply, { requestId: 'ra-1', fromClick: false });
  expectNoButton('a request that no click on the page explains');

  // A click in no message (so no reply to go back to)
  const stray = app.window.document.createElement('button');
  stray.setAttribute('aria-label', 'Read aloud');
  app.window.document.body.prepend(stray);
  stray.click();
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-2', { fromClick: true });
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-2', { reason: 'error' });
  expectNoButton('a button outside any reply');

  // Read aloud then Copy in the same reply: which label is Read aloud is unsure
  reply.trigger.click();
  reply.toolbar.querySelector('[aria-label="Copy"]').click();
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-3', { fromClick: true });
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-3', { reason: 'error' });
  expectNoButton('an ambiguous click');

  // The reply left the page before the failure
  reply.trigger.click();
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-4', { fromClick: true });
  reply.turn.remove();
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-4', { reason: 'error' });
  expectNoButton('the reply is off the page');

  // The user switched chats (the same message id may even exist there)
  const again = addReplyWithId(app, 'm1');
  again.trigger.click();
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-5', { fromClick: true });
  app.window.history.pushState({}, '', '/c/another-chat');
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-5', { reason: 'error' });
  expectNoButton('another chat');
});

test('Try again: the offer follows the page — withdrawn when the reply leaves, back when it returns, and never pressed blind', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const reply = addReplyWithId(app, 'm1');
  await failedClip(app, reply);
  assert.ok(visible(app, RETRY));
  await tick(150); // past the player's own open-focus
  app.$(RETRY).focus();

  const next = reply.turn.nextSibling;
  reply.turn.remove(); // ChatGPT took the reply off the page
  await until(() => !visible(app, RETRY), 'the offer to be withdrawn', 2500);
  assert.equal(app.$('.error-text').textContent, FULL_COPY);
  assert.equal(app.window.document.activeElement, app.$('.close-button'), 'focus is not left on a hidden button');

  app.window.document.body.insertBefore(reply.turn, next);
  await until(() => visible(app, RETRY), 'the offer to return', 2500);
  assert.equal(app.$('.error-text').textContent, SHORT_COPY);

  // Gone again, and pressed before the player noticed: nothing is clicked
  reply.turn.remove();
  app.$(RETRY).click();
  await tick(300);
  assert.deepEqual(reply.clicks, []);
  assert.ok(!visible(app, RETRY));
});

test('Try again: not offered where only a page reload helps, or after a failed Autoplay advance', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const clicks = [];
  const reply = addReplyWithId(app, 'm1', { clicks });
  addReplyWithId(app, 'm2', { clicks });
  reply.trigger.click();
  await app.send('REPLAY_UNAVAILABLE', 'ra-1');
  assert.ok(app.shown('.error-message'));
  assert.match(app.$('.error-text').textContent, /Reload the page/);
  assert.ok(!visible(app, RETRY), 'a clip no longer in memory');

  reply.trigger.click();
  const audio = await app.loadClip('ra-2');
  failWith(audio);
  assert.match(app.$('.error-text').textContent, /Reload the page/);
  assert.ok(!visible(app, RETRY), 'a clip that cannot be played');
  app.$('.close-button').click();

  // Autoplay pressed the next reply and nothing started: another reply, so no button
  reply.trigger.click();
  const second = await app.loadClip('ra-3');
  app.$('.continuous-button').click();
  await end(app, second);
  await until(() => app.shown('.error-message'), 'the advance failure', ADVANCE_TIMEOUT + 1000);
  assert.match(app.$('.error-text').textContent, /Autoplay stopped/);
  assert.ok(!visible(app, RETRY), 'a failed advance');
});

test('Try again: after ChatGPT re-renders the reply it still presses that reply’s control, never another reply’s', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const clicks = [];
  addReplyWithId(app, 'm1', { clicks });
  const reply = addReplyWithId(app, 'm2', { clicks });
  await failedClip(app, reply);
  // A remount: the same message id on new nodes, placed first on the page
  reply.turn.remove();
  const remounted = addReplyWithId(app, 'm2', { clicks });
  app.window.document.body.prepend(remounted.turn);
  await until(() => visible(app, RETRY), 'the offer', 2500);
  let pressed = null;
  remounted.trigger.addEventListener('click', () => (pressed = 'remounted'));
  reply.trigger.addEventListener('click', () => (pressed = 'detached'));
  app.$(RETRY).click();
  await tick(250);
  assert.deepEqual(clicks, ['read:m2']);
  assert.equal(pressed, 'remounted');
});

test('Try again: Read aloud under "More actions" is opened and pressed; a menu without it is closed again', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const clicks = [];
  const reply = addReplyWithId(app, 'm1', { clicks, menu: true });
  await failedClip(app, reply);
  assert.ok(visible(app, RETRY));
  app.$(RETRY).click();
  await until(() => clicks.length === 2, 'the menu item press');
  assert.deepEqual(clicks, ['more:m1', 'read:m1']);
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-2', { fromClick: true });
  assert.ok(!app.shown('.error-message'));

  // Now ChatGPT's menu has no such item (say it shows "Stop" instead)
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-2', { reason: 'error' });
  assert.ok(visible(app, RETRY));
  const doc = app.window.document;
  let escaped = 0;
  reply.trigger.addEventListener(
    'click',
    () => {
      const item = doc.querySelector('[role="menu"] [role="menuitem"]');
      item.setAttribute('aria-label', 'Stop');
      item.parentElement.addEventListener('keydown', (e) => e.key === 'Escape' && escaped++);
    },
  );
  clicks.length = 0;
  app.$(RETRY).click();
  await until(() => !visible(app, RETRY), 'the offer to be withdrawn', 4000);
  assert.deepEqual(clicks, ['more:m1'], 'the unknown item was not pressed');
  assert.equal(escaped, 1, 'the menu we opened is closed');
  assert.equal(doc.querySelector('[role="menu"]'), null);
  assert.equal(app.$('.error-text').textContent, FULL_COPY);
});

test('Try again: a press that starts nothing withdraws the button, says how to do it by hand, and wedges nothing', async (t) => {
  const app = await loadPlayer({ storage: PREFS_ON });
  t.after(app.close);
  const clicks = [];
  const reply = addReplyWithId(app, 'm1', { clicks });
  await failedClip(app, reply);
  await tick(150); // past the player's own open-focus
  app.$(RETRY).focus();
  app.$(RETRY).click();
  await tick(300);
  assert.deepEqual(clicks, ['read:m1']);
  assert.ok(visible(app, RETRY), 'still waiting for ChatGPT');
  await until(() => !visible(app, RETRY), 'the offer to be withdrawn', ADVANCE_TIMEOUT + 1500);
  assert.equal(app.$('.error-text').textContent, FULL_COPY);
  assert.equal(app.window.document.activeElement, app.$('.close-button'));
  assert.ok(app.warnings.some((w) => /Try again/.test(w)), 'one console line');
  assert.deepEqual(clicks, ['read:m1'], 'pressed once: no retry loop');
  await tick(1300);
  assert.ok(!visible(app, RETRY), 'not offered again for this failure');

  // Autoplay is not left thinking a clip is on its way: a new reply is read
  await generateReply(app, 'm2', { clicks });
  await until(() => clicks.includes('read:m2'), 'Autoplay to read the new reply', 4000);
});

test('Try again: the audio stopped arriving — ChatGPT’s control shows Stop, so it is stopped first, then started again', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const clock = jumpableClock(app);
  const reply = addReplyWithId(app, 'm1');
  // ChatGPT's control toggles: Read aloud -> Stop while it reads, and back
  const pressed = [];
  reply.trigger.addEventListener('click', () => {
    const label = reply.trigger.getAttribute('aria-label');
    pressed.push(label);
    reply.trigger.setAttribute('aria-label', label === 'Read aloud' ? 'Stop' : 'Read aloud');
  });
  reply.trigger.click();
  const audio = await streamClip(app);
  setBuffered(audio, 12);
  audio.currentTime = 12;
  fire(app, audio, 'waiting');
  await until(() => BUFFERING.test(tipText(app)), 'Buffering');
  assert.ok(!visible(app, NOTICE_RETRY), 'no button while it is only buffering');
  clock.advance(21_000);
  await until(() => STOPPED_ARRIVING.test(tipText(app)), 'the stopped-arriving message');
  await until(() => visible(app, NOTICE_RETRY), 'the button');
  assert.equal(tipText(app), 'The audio stopped arriving.', 'the sentence does not repeat the button');
  assert.match(statusText(app), /stopped arriving/);

  pressed.length = 0;
  app.$(NOTICE_RETRY).click();
  app.$(NOTICE_RETRY).click();
  await tick(50);
  assert.deepEqual(pressed, ['Stop'], 'ChatGPT’s own Stop first');
  // ChatGPT cancels its request; the interceptor reports the abort
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-1', { aborted: true });
  await until(() => pressed.length === 2, 'the second press');
  assert.deepEqual(pressed, ['Stop', 'Read aloud']);
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-2', { fromClick: true });
  assert.ok(app.player().classList.contains('visible') && app.shown('.loading-spinner'), 'loading the new clip');
  await tick(ADVANCE_TIMEOUT + 300);
  assert.deepEqual(pressed, ['Stop', 'Read aloud'], 'and nothing more');
  assert.ok(!app.shown('.error-message'));
});

test('Try again: when the audio stopped arriving and Read aloud never comes back, it says so instead of closing silently', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const clock = jumpableClock(app);
  const reply = addReplyWithId(app, 'm1');
  reply.trigger.click();
  const audio = await streamClip(app);
  reply.trigger.setAttribute('aria-label', 'Stop'); // reading: the control now stops
  reply.clicks.length = 0;
  setBuffered(audio, 12);
  audio.currentTime = 12;
  fire(app, audio, 'waiting');
  await until(() => BUFFERING.test(tipText(app)), 'Buffering');
  clock.advance(21_000);
  await until(() => visible(app, NOTICE_RETRY), 'the button', 4000);
  app.$(NOTICE_RETRY).click();
  await tick(50);
  assert.deepEqual(reply.clicks, ['read:m1'], 'one press: the Stop');
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-1', { aborted: true });
  assert.ok(app.player().classList.contains('hidden'), 'the old clip is over');
  clock.advance(4000); // the label never returns to Read aloud
  await until(() => app.shown('.error-message'), 'the failure to be shown');
  assert.equal(app.$('.error-text').textContent, FULL_COPY);
  assert.ok(!visible(app, RETRY));
  assert.deepEqual(reply.clicks, ['read:m1'], 'an unknown label is never pressed twice');
});

test('Try again: Close while it is restarting cancels it; a new read-aloud from elsewhere also ends it', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const clock = jumpableClock(app);
  const reply = addReplyWithId(app, 'm1');
  const stall = async (requestId) => {
    reply.trigger.setAttribute('aria-label', 'Read aloud');
    reply.trigger.click();
    const audio = await streamClip(app, requestId);
    reply.trigger.setAttribute('aria-label', 'Stop');
    reply.clicks.length = 0;
    setBuffered(audio, 12);
    audio.currentTime = 12;
    fire(app, audio, 'waiting');
    await until(() => BUFFERING.test(tipText(app)), 'Buffering');
    clock.advance(21_000);
    await until(() => visible(app, NOTICE_RETRY), 'the button', 4000);
  };
  await stall('ra-1');
  app.$(NOTICE_RETRY).click();
  await tick(50);
  assert.deepEqual(reply.clicks, ['read:m1']);
  app.$('.close-button').click(); // the user gives up
  reply.trigger.setAttribute('aria-label', 'Read aloud');
  await tick(500);
  assert.deepEqual(reply.clicks, ['read:m1'], 'nothing is started after Close');
  assert.ok(app.player().classList.contains('hidden'));

  await stall('ra-2');
  app.$(NOTICE_RETRY).click();
  await tick(50);
  // Another read-aloud begins first (the user pressed one themselves)
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-3', { fromClick: false });
  reply.trigger.setAttribute('aria-label', 'Read aloud');
  await tick(500);
  assert.deepEqual(reply.clicks, ['read:m1'], 'no second clip is started on top of it');
});

test('Try again: focus goes to the button when the error takes the controls away, and to Play once the retry loads', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const doc = app.window.document;
  const reply = addReplyWithId(app, 'm1');
  app.key(doc.body, 'Tab'); // a keyboard user
  reply.trigger.click();
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-1', { fromClick: true });
  await tick(150); // focus lands on play while it loads
  assert.equal(doc.activeElement, app.$('.play-pause-button'));
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-1', { reason: 'error' });
  assert.equal(doc.activeElement, app.$(RETRY), 'on Try again, the one thing to do');
  // Close comes right after it for Tab, and Escape still closes
  assert.ok(app.$(RETRY).compareDocumentPosition(app.$('.close-button')) & app.window.Node.DOCUMENT_POSITION_PRECEDING);

  app.$(RETRY).click();
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-2', { fromClick: true });
  await tick(150);
  assert.equal(doc.activeElement, app.$('.play-pause-button'), 'not dropped to the page');

  // With focus elsewhere on the page, an error never pulls it in
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-2', { reason: 'error' });
  doc.getElementById('composer').focus();
  await failedClip(app, reply, { requestId: 'ra-3' });
  assert.equal(doc.activeElement, doc.getElementById('composer'));
});

test('Try again: the button is clickable in the failed (disabled) player, labelled in the user’s language, and inserted as text', async (t) => {
  const app = await loadPlayer({ getMessage: (key) => `«${key}» "<b>&'` });
  t.after(app.close);
  const reply = addReplyWithId(app, 'm1');
  await failedClip(app, reply);
  assert.ok(app.player().classList.contains('disabled'), 'the failed player is in its disabled state');
  const css = [...app.window.document.querySelectorAll('style')].map((s) => s.textContent).join('\n');
  const rule = (selector) => css.match(new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`))?.[1] ?? '';
  // .disabled turns pointer events off for every button; like Close, this one is exempt
  assert.match(rule('#custom-chatgpt-audio-player.disabled .retry-button'), /pointer-events:\s*auto/);
  assert.match(rule('#custom-chatgpt-audio-player.disabled .retry-button'), /opacity:\s*1/);
  assert.ok(app.$(RETRY).textContent.includes('«pTryAgain»'));
  assert.ok(app.$('.error-text').textContent.includes('«pLoadErrorShort»'));
  assert.equal(app.$(RETRY).getAttribute('type'), 'button');
  assert.equal(app.player().querySelectorAll('b').length, 0);
});

test('Try again: withdrawn when the user switches chats, even if the old reply is still in the page', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const reply = addReplyWithId(app, 'm1');
  await failedClip(app, reply);
  assert.ok(visible(app, RETRY));
  app.window.history.pushState({}, '', '/c/another-chat');
  await until(() => !visible(app, RETRY), 'the button to be withdrawn');
  assert.equal(app.$('.error-text').textContent, FULL_COPY);
  const before = reply.clicks.length;
  app.$(RETRY).click(); // a press that was already on its way
  await tick(50);
  assert.equal(reply.clicks.length, before, 'nothing is pressed in the other chat');
});

// ---- Shortcuts people can learn: real keys on the controls, and a Shortcuts list ----

const ALL_KEYS = { rewind: 'Alt+Shift+J', 'play-pause': 'Alt+Shift+K', forward: 'Alt+Shift+L', 'back-to-reading': 'Alt+Shift+H' };
const describedBy = (app, element) =>
  (element.getAttribute('aria-describedby') ?? '')
    .split(/\s+/)
    .filter(Boolean)
    .map((id) => app.window.document.getElementById(id)?.textContent ?? '(missing)');
const openShortcuts = async (app) => {
  app.$('.shortcuts-button').click();
  await tick(10);
};
// The panel's rows as [name, keys…] (or [name, 'Not set'])
const shortcutRows = (app) =>
  [...app.$('.shortcuts-list').children].map((row) => [
    row.querySelector('.shortcut-name').textContent,
    ...[...row.querySelectorAll('kbd')].map((kbd) => kbd.textContent),
    ...[...row.querySelectorAll('.shortcut-none')].map((none) => none.textContent),
  ]);

test('shortcut hints: each control shows its real key in the tooltip and accessible description; an unassigned key is never advertised', async (t) => {
  const app = await loadPlayer(); // rewind and forward assigned, play/pause unassigned, back-to-reading unreported
  t.after(app.close);
  await app.loadClip();
  await tick(10);
  const rewind = app.$('.skip-backward');
  assert.equal(rewind.title, 'Rewind 10 seconds (Alt+Shift+J)');
  assert.equal(rewind.getAttribute('aria-label'), 'Rewind 10 seconds', 'the name stays the name');
  assert.equal(rewind.getAttribute('aria-keyshortcuts'), 'Alt+Shift+J');
  assert.deepEqual(describedBy(app, rewind), ['Shortcuts: Alt+Shift+J']);
  assert.equal(app.$('.skip-forward').title, 'Forward 10 seconds (Alt+Shift+L)');

  const play = app.$('.play-pause-button');
  assert.ok(!/\(/.test(play.title), 'no key in the tooltip of an unassigned command');
  assert.equal(play.getAttribute('aria-keyshortcuts'), null);
  assert.equal(play.getAttribute('aria-describedby'), 'chatgpt-ra-playback-status', 'only its playback status');
  const chip = app.$('.back-to-reading');
  assert.equal(chip.title, 'Back to reading');
  assert.equal(chip.getAttribute('aria-keyshortcuts'), null);
  assert.equal(chip.getAttribute('aria-describedby'), null);
});

test('shortcut hints: play/pause keeps its key as the label changes; macOS glyph keys are spelled out for assistive tech', async (t) => {
  const app = await loadPlayer({ shortcuts: { ...ALL_KEYS, rewind: '⌃⇧J', 'play-pause': '⌥⇧K' } });
  t.after(app.close);
  const audio = await app.loadClip();
  await tick(150);
  const play = app.$('.play-pause-button');
  assert.equal(play.title, 'Pause (⌥⇧K)');
  assert.equal(play.getAttribute('aria-keyshortcuts'), 'Alt+Shift+K');
  assert.deepEqual(describedBy(app, play), ['Audio is playing', 'Shortcuts: Option+Shift+K']);
  audio.pause();
  await until(() => play.getAttribute('aria-label') === 'Play', 'the paused state');
  assert.equal(play.title, 'Play (⌥⇧K)');
  assert.equal(app.$('.skip-backward').title, 'Rewind 10 seconds (⌃⇧J)');
  assert.equal(app.$('.skip-backward').getAttribute('aria-keyshortcuts'), 'Control+Shift+J');
  assert.deepEqual(describedBy(app, app.$('.skip-backward')), ['Shortcuts: Ctrl+Shift+J']);
  assert.equal(app.$('.back-to-reading').title, 'Back to reading (Alt+Shift+H)');
});

test('shortcut hints: keys the worker cannot report are not shown at all, and a key removed later disappears', async (t) => {
  const app = await loadPlayer({ shortcuts: null });
  t.after(app.close);
  await app.loadClip();
  await tick(10);
  for (const selector of ['.skip-backward', '.skip-forward', '.play-pause-button', '.back-to-reading']) {
    assert.ok(!/\(/.test(app.$(selector).title), selector);
    assert.equal(app.$(selector).getAttribute('aria-keyshortcuts'), null, selector);
  }
  // The keys are read again each time the player opens
  app.$('.close-button').click();
  app.worker.shortcuts = ALL_KEYS;
  await app.loadClip('ra-2');
  await tick(10);
  assert.equal(app.$('.skip-backward').title, 'Rewind 10 seconds (Alt+Shift+J)');
  app.$('.close-button').click();
  app.worker.shortcuts = { ...ALL_KEYS, rewind: '' };
  await app.loadClip('ra-3');
  await tick(10);
  assert.equal(app.$('.skip-backward').title, 'Rewind 10 seconds');
  assert.deepEqual(describedBy(app, app.$('.skip-backward')), []);
  // Anything that is not a string never reaches the page
  app.$('.close-button').click();
  app.worker.shortcuts = { rewind: { toString: () => 'x' }, forward: 7 };
  await app.loadClip('ra-4');
  await tick(10);
  assert.equal(app.$('.skip-backward').title, 'Rewind 10 seconds');
  assert.equal(app.$('.skip-forward').title, 'Forward 10 seconds');
});

test('Shortcuts entry: one small button lists the live keys, marks unassigned ones, and mentions media keys, arrows and the sentence click', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  await app.loadClip();
  await tick(10);
  const entry = app.$('.shortcuts-button');
  const panel = app.$('.shortcuts-panel');
  assert.ok(visible(app, '.shortcuts-button'), 'in the status line, while the player is open');
  assert.equal(entry.textContent.trim(), 'Shortcuts');
  assert.equal(entry.getAttribute('aria-expanded'), 'false');
  assert.equal(entry.getAttribute('aria-controls'), panel.id);
  assert.ok(panel.hidden, 'closed to begin with');

  await openShortcuts(app);
  assert.ok(!panel.hidden);
  assert.equal(entry.getAttribute('aria-expanded'), 'true');
  assert.equal(panel.getAttribute('aria-label'), 'Shortcuts');
  assert.deepEqual(shortcutRows(app), [
    ['Rewind 10 seconds', 'Alt', 'Shift', 'J'],
    ['Play / pause', 'Not set'],
    ['Forward 10 seconds', 'Alt', 'Shift', 'L'],
    ['Back to reading', 'Not set'],
    ['Previous reply', 'Not set'],
    ['Next reply', 'Not set'],
    ['Media keys work too', '⏮︎', '⏯︎', '⏭︎'],
    ['Skip 10 seconds while the player is focused', '←', '→'],
    ['+ click a sentence to play from there', 'Alt'],
  ]);
  assert.ok(visible(app, '.shortcuts-change'));
  assert.equal(app.$('.shortcuts-change').textContent, 'Change shortcuts');

  // A key changed in the browser's settings shows when the user comes back
  app.worker.shortcuts = { ...ALL_KEYS, rewind: 'Ctrl+Shift+9' };
  app.window.document.dispatchEvent(new app.window.Event('visibilitychange'));
  await tick(10);
  assert.deepEqual(shortcutRows(app).slice(0, 2), [['Rewind 10 seconds', 'Ctrl', 'Shift', '9'], ['Play / pause', 'Alt', 'Shift', 'K']]);
  assert.equal(app.$('.skip-backward').title, 'Rewind 10 seconds (Ctrl+Shift+9)');

  // With Follow along off the sentence click does nothing, so it is not listed
  app.$('.follow-button').click();
  entry.click();
  await openShortcuts(app);
  assert.ok(!shortcutRows(app).some(([name]) => /click a sentence/.test(name)));
});

test('Shortcuts entry: the open list keeps the pill unfolded, Escape closes it before the player, and closing the player closes it', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  await app.loadClip();
  await tick(150);
  const entry = app.$('.shortcuts-button');
  const panel = app.$('.shortcuts-panel');
  await openShortcuts(app);
  app.window.document.getElementById('composer').focus(); // reading the list, focus elsewhere
  await tick(1800); // past the idle fold
  assert.ok(!app.player().classList.contains('mini'), 'not folded while the list is open');

  app.$('.shortcuts-change').focus();
  app.key(app.$('.shortcuts-change'), 'Escape');
  assert.ok(panel.hidden, 'Escape closes the list');
  assert.ok(app.player().classList.contains('visible'), 'not the player');
  assert.equal(app.window.document.activeElement, entry, 'focus returns to the entry');
  assert.equal(entry.getAttribute('aria-expanded'), 'false');

  await openShortcuts(app);
  entry.click(); // the entry toggles
  assert.ok(panel.hidden);
  await openShortcuts(app);
  app.$('.close-button').click();
  assert.ok(panel.hidden, 'closed with the player');
  await app.loadClip('ra-2');
  assert.ok(panel.hidden, 'and still closed when the player opens again');

  // An error takes the status line away, and the list with it
  await openShortcuts(app);
  failWith(app.window.document.getElementById(AUDIO_ID));
  assert.ok(panel.hidden);
});

test('Change shortcuts: asks the service worker once to open the browser settings; nothing else is sent', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const audio = await app.loadClip();
  await tick(10);
  await openShortcuts(app);
  app.asked.length = 0;
  app.$('.shortcuts-change').click();
  app.$('.shortcuts-change').click(); // a double click
  await tick(10);
  assert.equal(JSON.stringify(app.asked), JSON.stringify([{ type: 'open-shortcut-settings' }]));
  // A real double click is two events: the worker has answered between them
  app.$('.shortcuts-change').click();
  await tick(10);
  assert.equal(app.asked.length, 1, 'one settings tab for a double click, not two');
  assert.equal(audio.paused, false, 'playback is not disturbed');
  assert.ok(app.$('.shortcuts-note').hidden, 'no note when it opened');
  assert.ok(visible(app, '.shortcuts-change'));
});

test('Change shortcuts: a browser that cannot open the page gets a quiet note saying where to look', async (t) => {
  const app = await loadPlayer({ openSettings: false });
  t.after(app.close);
  await app.loadClip();
  await tick(10);
  await openShortcuts(app);
  app.$('.shortcuts-change').focus();
  app.$('.shortcuts-change').click();
  await tick(10);
  assert.ok(!visible(app, '.shortcuts-change'), 'the action that does nothing is withdrawn');
  assert.ok(visible(app, '.shortcuts-note'));
  assert.equal(app.$('.shortcuts-note').textContent, "You can change shortcuts in your browser's extension settings.");
  assert.equal(app.window.document.activeElement, app.$('.shortcuts-button'), 'focus is not dropped');
  assert.ok(!app.shown('.error-message'), 'not an error');
  assert.equal(app.warnings.length, 0, 'and nothing in the console');

  // A worker that does not answer at all is handled the same way
  const silent = await loadPlayer({ openSettings: () => new Promise((_, reject) => reject(new Error('no receiver'))) });
  t.after(silent.close);
  await silent.loadClip();
  await tick(10);
  await openShortcuts(silent);
  silent.$('.shortcuts-change').click();
  await tick(10);
  assert.ok(visible(silent, '.shortcuts-note'));
});

test('Shortcuts entry: a browser with no shortcut keys lists what does work, with no "Not set" rows and no dead button', async (t) => {
  const app = await loadPlayer({ shortcuts: null });
  t.after(app.close);
  await app.loadClip();
  await tick(10);
  await openShortcuts(app);
  assert.deepEqual(shortcutRows(app).map(([name]) => name), [
    'Media keys work too',
    'Skip 10 seconds while the player is focused',
    '+ click a sentence to play from there',
  ]);
  assert.ok(!visible(app, '.shortcuts-change'));
  assert.equal(app.$('.shortcuts-note').textContent, "You can change shortcuts in your browser's extension settings.");
});

test('Shortcuts entry: usable while a clip is still loading, by touch-sized targets, and its text is translated and escaped', async (t) => {
  const app = await loadPlayer({ getMessage: (key) => `«${key}» "<b>&'`, shortcuts: ALL_KEYS });
  t.after(app.close);
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-1', { fromClick: true });
  await tick(10);
  assert.ok(app.player().classList.contains('disabled'), 'loading');
  const css = [...app.window.document.querySelectorAll('style')].map((s) => s.textContent).join('\n');
  const rule = (selector) => css.match(new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`))?.[1] ?? '';
  const enabled = rule('#custom-chatgpt-audio-player.disabled .shortcuts-button,\n      #custom-chatgpt-audio-player.disabled .shortcuts-change');
  assert.match(enabled, /pointer-events:\s*auto/, 'not switched off with the loading controls');
  assert.match(css, /@media \(pointer: coarse\)[^}]*\{[^}]*\.shortcuts-button[^}]*\{[^}]*min-height:\s*3\dpx/s, 'a finger-sized target on touch screens');
  assert.match(rule('#custom-chatgpt-audio-player .shortcuts-panel'), /contain:\s*inline-size/, 'the list never widens the pill');

  await openShortcuts(app);
  const texts = [
    app.$('.shortcuts-button').textContent,
    app.$('.shortcuts-panel').getAttribute('aria-label'),
    app.$('.shortcuts-change').textContent,
    ...shortcutRows(app).map(([name]) => name),
  ];
  assert.deepEqual(texts.filter((text) => !text.includes('«')), [], 'untranslated strings');
  assert.equal(app.player().querySelectorAll('b').length, 0, 'inserted as text');
  assert.ok(app.$('.skip-backward').title.includes('«cmdRewind»') && app.$('.skip-backward').title.includes('(Alt+Shift+J)'));
});

test('arrow keys: Left/Right inside the player skip 10 s, without touching the sliders, the speed menu or the page', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const doc = app.window.document;
  const audio = await app.loadClip('ra-1', { duration: 120 });
  await tick(10);
  // Returns whether the key was taken (default prevented)
  const press = (element, key, modifiers = {}) =>
    !element.dispatchEvent(new app.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...modifiers }));
  audio.currentTime = 50;
  assert.equal(press(app.$('.play-pause-button'), 'ArrowRight'), true);
  assert.equal(audio.currentTime, 60);
  assert.equal(press(app.$('.follow-button'), 'ArrowLeft'), true);
  assert.equal(press(app.$('.close-button'), 'ArrowLeft'), true);
  assert.equal(audio.currentTime, 40, 'from any control');
  assert.equal(app.$('.current-time').textContent, '0:40', 'the time display follows at once');

  // The progress slider keeps its own ±5 s arrows and Shift+arrow steps
  audio.currentTime = 50;
  press(app.$('.progress-bar'), 'ArrowRight');
  assert.equal(audio.currentTime, 55, 'not 5 + 10');
  press(app.$('.progress-bar'), 'ArrowLeft', { shiftKey: true });
  assert.equal(audio.currentTime, 45, 'Shift+arrow on the slider: one 10 s step, not two');

  // The volume slider and the speed menu keep the arrows to themselves
  audio.currentTime = 50;
  assert.equal(press(app.$('.volume-input'), 'ArrowRight'), false);
  assert.equal(press(app.$('.speed-button'), 'ArrowRight'), false);
  app.key(app.$('.speed-button'), 'ArrowDown');
  assert.equal(press(doc.activeElement, 'ArrowLeft'), false);
  assert.equal(audio.currentTime, 50);
  app.key(doc.activeElement, 'Escape');

  // Modified arrows are the browser's or the system's (Alt+Left is Back)
  for (const modifier of ['altKey', 'ctrlKey', 'metaKey', 'shiftKey']) {
    assert.equal(press(app.$('.play-pause-button'), 'ArrowLeft', { [modifier]: true }), false, modifier);
  }
  assert.equal(audio.currentTime, 50);

  // Keys on the page are never taken, and there is no player-wide Space
  const composer = doc.getElementById('composer');
  assert.equal(press(composer, 'ArrowLeft'), false);
  assert.equal(press(doc.body, 'ArrowRight'), false);
  assert.equal(audio.currentTime, 50);
  assert.equal(press(app.$('.follow-button'), ' '), false);
  assert.equal(press(app.player(), ' '), false);
  assert.equal(audio.paused, false, 'Space pressed on another control does not pause');

  // With no clip there is nothing to skip: the key is left alone
  app.$('.close-button').click();
  assert.equal(press(app.$('.play-pause-button'), 'ArrowRight'), false);
});

test('arrow keys: Left is always back and Right forward, also in a right-to-left player', async (t) => {
  const app = await loadPlayer({ getMessage: (key) => (key === 'langTag' ? 'he' : '') });
  t.after(app.close);
  assert.equal(app.player().dir, 'rtl');
  const audio = await app.loadClip('ra-1', { duration: 120 });
  audio.currentTime = 50;
  app.key(app.$('.play-pause-button'), 'ArrowLeft');
  assert.equal(audio.currentTime, 40);
  app.key(app.$('.play-pause-button'), 'ArrowRight');
  assert.equal(audio.currentTime, 50);
});

// ---- RT-105: after an extension update the old script loses its connection ----

const RELOAD_HINT = 'Reload this page to use shortcuts';

test('RT-105: a lost extension context says "Reload this page to use shortcuts" in the tip line and the list, quietly', async (t) => {
  const app = await loadPlayer({ shortcuts: ALL_KEYS });
  t.after(app.close);
  let audio = await app.loadClip();
  await tick(10);
  assert.equal(app.$('.skip-backward').title, 'Rewind 10 seconds (Alt+Shift+J)');
  app.$('.close-button').click();

  app.worker.alive = false; // the extension was updated: this script is orphaned
  audio = await app.loadClip('ra-2');
  await tick(10);
  assert.equal(tipText(app), RELOAD_HINT, 'the first tip when the player opens');
  assert.equal(app.$('.tip').querySelectorAll('kbd').length, 0);
  assert.doesNotMatch(statusText(app), /Reload/, 'not announced over the playback status');
  assert.ok(!app.shown('.error-message'), 'not an error');
  assert.equal(audio.paused, false, 'playback goes on');
  assert.equal(app.warnings.length, 0);
  // The keys no longer work, so they are no longer advertised
  assert.equal(app.$('.skip-backward').title, 'Rewind 10 seconds');
  assert.equal(app.$('.skip-backward').getAttribute('aria-keyshortcuts'), null);

  await openShortcuts(app);
  assert.equal(app.$('.shortcuts-note').textContent, RELOAD_HINT);
  assert.ok(visible(app, '.shortcuts-note'));
  assert.ok(!visible(app, '.shortcuts-change'), 'the settings cannot be opened from an orphaned page');
  assert.deepEqual(shortcutRows(app).map(([name]) => name), [
    'Media keys work too', // these still work without the extension's worker
    'Skip 10 seconds while the player is focused',
    '+ click a sentence to play from there',
  ]);
  // The player itself still works
  app.$('.play-pause-button').click();
  assert.equal(audio.paused, true);
});

test('RT-105: a context lost while the player is open is noticed when the list is opened or the action pressed, and stays in the user’s language', async (t) => {
  const app = await loadPlayer({ shortcuts: ALL_KEYS, getMessage: (key) => (key === 'langTag' ? 'de' : `«${key}»`) });
  t.after(app.close);
  await app.loadClip();
  await tick(10);
  await openShortcuts(app);
  assert.ok(visible(app, '.shortcuts-change'));
  app.worker.alive = false;
  app.$('.shortcuts-change').click();
  await tick(10);
  assert.equal(app.$('.shortcuts-note').textContent, '«pReloadForShortcuts»', 'translated, though chrome.i18n is gone too');
  assert.ok(!visible(app, '.shortcuts-change'));
  assert.equal(shortcutRows(app).length, 3, 'the dead keys are no longer listed');
  assert.equal(app.$('.skip-backward').title, '«cmdRewind»');
  assert.equal(app.asked.filter((m) => m.type === 'open-shortcut-settings').length, 0);

  // Opening the list is enough to notice
  const other = await loadPlayer({ shortcuts: ALL_KEYS });
  t.after(other.close);
  await other.loadClip();
  await tick(10);
  other.worker.alive = false;
  await openShortcuts(other);
  assert.equal(other.$('.shortcuts-note').textContent, RELOAD_HINT);
  // ...and the hint is the next tip, without the pill being forced open or anything announced
  assert.doesNotMatch(statusText(other), /Reload/);
});

// ---- Owner rule (2026-12-27): every 1.9.0 shortcut keeps working exactly as it did ----

test('1.9.0 shortcuts are kept: the four commands keep their names, default keys and actions', async (t) => {
  // Users' own key assignments are tied to these command names, so a rename
  // would silently unassign them. New keys may be added; these may not change.
  const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
  const { 'previous-reply': previous, 'next-reply': next, ...kept } = manifest.commands;
  // Added in 1.11.0, with no default key (Chrome allows four)
  assert.deepEqual([previous, next], [{ description: '__MSG_pPrevReply__' }, { description: '__MSG_pNextReply__' }]);
  assert.deepEqual(kept, {
    rewind: { suggested_key: { default: 'Alt+Shift+J', mac: 'MacCtrl+Shift+J' }, description: '__MSG_cmdRewind__' },
    'play-pause': { suggested_key: { default: 'Alt+Shift+K', mac: 'MacCtrl+Shift+K' }, description: '__MSG_cmdPlayPause__' },
    forward: { suggested_key: { default: 'Alt+Shift+L', mac: 'MacCtrl+Shift+L' }, description: '__MSG_cmdForward__' },
    'back-to-reading': { suggested_key: { default: 'Alt+Shift+H', mac: 'MacCtrl+Shift+H' }, description: '__MSG_pBackToReading__' },
  });

  // What each command does in the player
  const app = await loadPlayer();
  t.after(app.close);
  const audio = await app.loadClip('ra-1', { duration: 120 });
  audio.currentTime = 50;
  assert.equal(await app.command('rewind'), true);
  assert.equal(audio.currentTime, 40, 'rewind: back 10 s');
  assert.equal(await app.command('forward'), true);
  assert.equal(audio.currentTime, 50, 'forward: on 10 s');
  assert.equal(await app.command('play-pause'), true);
  assert.equal(audio.paused, true, 'play-pause: pauses');
  assert.equal(await app.command('play-pause'), true);
  assert.equal(audio.paused, false, 'play-pause: plays');
  assert.equal(await app.command('back-to-reading'), true);
  assert.equal(audio.currentTime, 50, 'back-to-reading: playback untouched');
  assert.equal(audio.paused, false);
  assert.equal(await app.command('something-else'), 'no reply', 'and nothing else is a command');

  // Media keys, the slider's keys and Escape, with the Shortcuts list closed
  audio.currentTime = 50;
  app.mediaSession.handlers.previoustrack();
  assert.equal(audio.currentTime, 40);
  app.mediaSession.handlers.nexttrack();
  app.mediaSession.handlers.seekforward();
  app.mediaSession.handlers.seekbackward();
  assert.equal(audio.currentTime, 50);
  const slider = app.$('.progress-bar');
  for (const [key, expected] of [['ArrowRight', 55], ['ArrowUp', 60], ['ArrowLeft', 55], ['ArrowDown', 50], ['PageUp', 60], ['PageDown', 50], ['End', 120], ['Home', 0]]) {
    app.key(slider, key);
    assert.equal(audio.currentTime, expected, `slider ${key}`);
  }
  audio.currentTime = 50;
  slider.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'ArrowRight', shiftKey: true, bubbles: true, cancelable: true }));
  assert.equal(audio.currentTime, 60, 'slider Shift+Right (no sentence map: 10 s)');
  app.key(app.$('.play-pause-button'), 'Escape');
  assert.ok(app.player().classList.contains('hidden'), 'Escape closes the player');
});

// ---- Autoplay and replay integrity (RT-103, 104, 112, 113, 114) ----
//
// On a clock the test drives (loadTimed): every wait below is exact.

const LABEL_KEY = 'chatgpt-read-aloud-controls:readaloud';
const isHidden = (app) => app.player().classList.contains('hidden');

// One lock manager for several tabs, with the part of Web Locks the player
// uses: shared and exclusive modes, granted only when free. It refuses a
// request that would queue: the player must never be left waiting in line
// for a lock (a frozen tab could then be handed it and never give it back).
function sharedLocks() {
  const held = [];
  let requests = 0;
  let answers = Promise.resolve(); // slow(): the manager's answers wait for the returned function
  const slow = () => {
    let go;
    answers = new Promise((resolve) => (go = resolve));
    return go;
  };
  const forTab = (tab) => ({
    request: (name, options, callback) => {
      requests++;
      assert.equal(options.ifAvailable, true, 'the lock is only ever asked for with ifAvailable');
      const mode = options.mode ?? 'exclusive';
      return answers.then(async () => {
        const others = held.filter((lock) => lock.name === name);
        const free = mode === 'shared' ? others.every((lock) => lock.mode === 'shared') : others.length === 0;
        if (!free) return callback(null);
        const lock = { name, mode, tab };
        held.push(lock);
        try {
          return await callback(lock);
        } finally {
          if (held.includes(lock)) held.splice(held.indexOf(lock), 1);
        }
      });
    },
  });
  return {
    forTab,
    holders: () => held.map((lock) => `${lock.tab}:${lock.mode}`),
    requests: () => requests,
    slow,
    // The tab was closed or crashed: the browser releases what it held, and
    // the tab says nothing
    dropTab: (tab) => { for (const lock of held.filter((l) => l.tab === tab)) held.splice(held.indexOf(lock), 1); },
  };
}

// BroadcastChannel for several tabs: a message reaches every other channel of
// that name, never the sender
function channelHub() {
  const open = [];
  const posted = [];
  class FakeBroadcastChannel {
    constructor(name) { this.name = name; this.listeners = []; open.push(this); }
    addEventListener(type, listener) { if (type === 'message') this.listeners.push(listener); }
    postMessage(data) {
      posted.push({ name: this.name, data });
      for (const other of open) {
        if (other !== this && other.name === this.name) queueMicrotask(() => other.listeners.forEach((listener) => listener({ data })));
      }
    }
    close() {}
  }
  return { BroadcastChannel: FakeBroadcastChannel, posted };
}

// Autoplay on, the label known (reply `a` was read and its clip ended), and a
// clip that no page button explains now playing: nothing follows it in page
// order, so only the queue can continue from it
async function playingWithoutSource(app, clicks) {
  const a = addReplyWithId(app, 'a', { clicks });
  await primeAutoplay(app, a);
  const audio = await app.loadClip('ra-2', undefined, { fromClick: false });
  await tick(300); // (the page is looked at for ChatGPT's Stop control at most every 250 ms)
  return { a, audio };
}

// The user starts reply `id` with Autoplay on; the click then ages past the
// "own click" window
async function userListens(app, clicks, id = 'a', requestId = 'ra-1') {
  const reply = addReplyWithId(app, id, { clicks });
  reply.trigger.click();
  const audio = await app.loadClip(requestId);
  if (app.$('.continuous-button').getAttribute('aria-pressed') !== 'true') app.$('.continuous-button').click();
  await tick(1600);
  return { reply, audio };
}

test('RT-103: a new reply that finishes in the second between a clip ending and the player closing is read, not lost', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const { audio } = await playingWithoutSource(app, clicks);
  await generateReply(app, 'b', { clicks }); // it finishes generating...
  await tick(500);
  await end(app, audio); // ...half a second before the clip ends
  await tick(600); // the thread has settled: the reply is found while the ended clip is still up
  assert.deepEqual(clicks, ['read:a'], 'queued behind the ended clip');
  assert.ok(!isHidden(app));
  await tick(500); // the moment the player would have closed
  assert.deepEqual(clicks, ['read:a', 'read:b'], 'read instead of dropped');
  assert.ok(!isHidden(app), 'the player stays for it');
  // ...and if that click starts nothing, the player says so and closes as for any advance
  await tick(ADVANCE_TIMEOUT + 100);
  assert.match(app.$('.error-text').textContent, /Couldn't start the next reply/);
});

test('RT-103: a reply queued behind a clip that fails is read then, not after some later clip; a second failure starts nothing more', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const { audio } = await playingWithoutSource(app, clicks);
  await generateReply(app, 'b', { clicks });
  await tick(1300);
  assert.deepEqual(clicks, ['read:a'], 'queued while the clip plays');
  failWith(audio); // the clip fails
  await tick(50);
  assert.deepEqual(clicks, ['read:a', 'read:b'], 'the queued reply is read at the failure');

  // It loads; meanwhile another reply arrives and is queued; then it fails too
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-3', { fromClick: false });
  await generateReply(app, 'c', { clicks });
  await tick(2600); // (past the moment set aside for the click that started b)
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-3', { reason: 'error' });
  await tick(ADVANCE_TIMEOUT + 500);
  assert.deepEqual(clicks, ['read:a', 'read:b'], 'one failed start does not lead to another click');
  assert.ok(app.shown('.error-message'), 'the failure stays on show');
  // ...and the reply that was dropped is not read after a later, unrelated clip
  await end(app, await app.loadClip('ra-4', undefined, { fromClick: false }));
  await tick(1300);
  assert.deepEqual(clicks, ['read:a', 'read:b']);
});

test('RT-103: a clip that fails does not walk on through the page (only the queued new reply is read)', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const { audio } = await userListens(app, clicks, 'a');
  addReplyWithId(app, 'next', { clicks }); // the next reply on the page
  failWith(audio);
  await tick(ADVANCE_TIMEOUT + 500);
  assert.deepEqual(clicks, ['read:a'], 'nothing is started after a failure with nothing queued');
});

test('RT-103/112: a clip that stopped on a media error no longer counts as busy: the next new reply is read at once', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const { audio } = await playingWithoutSource(app, clicks);
  failWith(audio);
  await tick(50);
  assert.ok(app.shown('.error-message'));
  await generateReply(app, 'b', { clicks });
  await tick(1300);
  assert.deepEqual(clicks, ['read:a', 'read:b'], 'not queued behind the failed clip');
});

test('RT-112: "no longer in memory" over a request that was loading frees the busy state', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const a = addReplyWithId(app, 'a', { clicks });
  await primeAutoplay(app, a);
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-2', { fromClick: false }); // loading...
  await app.send('REPLAY_UNAVAILABLE', 'ra-3'); // ...then a click on a reply whose clip was dropped
  await generateReply(app, 'b', { clicks });
  await tick(1300);
  assert.deepEqual(clicks, ['read:a', 'read:b'], 'the new reply is read, not queued for ever');
});

test("RT-103: the queue is cleared by ChatGPT's Stop and by turning Autoplay off, and by nothing automatic", async (t) => {
  // Stop
  let app = await loadTimed();
  t.after(app.close);
  let clicks = [];
  await playingWithoutSource(app, clicks);
  await generateReply(app, 'b', { clicks });
  await tick(1300);
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-2', { aborted: true }); // ChatGPT's own Stop
  assert.ok(isHidden(app));
  await end(app, await app.loadClip('ra-3', undefined, { fromClick: false }));
  await tick(1300);
  assert.deepEqual(clicks, ['read:a'], 'dropped by Stop');
  app.close();

  // Autoplay off, then on again
  app = await loadTimed();
  t.after(app.close);
  clicks = [];
  const { audio } = await playingWithoutSource(app, clicks);
  await generateReply(app, 'b', { clicks });
  await tick(1300);
  app.$('.continuous-button').click();
  app.$('.continuous-button').click();
  await end(app, audio);
  await tick(1300);
  assert.deepEqual(clicks, ['read:a'], 'dropped by Autoplay off');
});

test('RT-103/114: an auto-start that starts nothing passes the turn to a reply queued meanwhile, once; two misses in a row forget the label', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const a = addReplyWithId(app, 'a', { clicks });
  await primeAutoplay(app, a);
  const missed = () => app.warnings.filter((w) => w.includes('the reply did not start')).length;
  await generateReply(app, 'b', { clicks }); // clicked, but ChatGPT asks for nothing
  await tick(1300);
  assert.deepEqual(clicks, ['read:a', 'read:b']);
  await generateReply(app, 'c', { clicks }); // arrives while that click is still awaited
  await tick(1300);
  assert.deepEqual(clicks, ['read:a', 'read:b'], 'queued, not clicked over the pending start');
  await tick(ADVANCE_TIMEOUT - 1600 + 100);
  assert.equal(missed(), 1);
  assert.deepEqual(clicks, ['read:a', 'read:b', 'read:c'], 'the queued reply gets its turn');
  assert.notEqual(app.window.localStorage.getItem(LABEL_KEY), null, 'one miss keeps the label');
  await tick(ADVANCE_TIMEOUT + 100);
  assert.equal(missed(), 2);
  assert.equal(app.window.localStorage.getItem(LABEL_KEY), null, 'two in a row forget it');
  await generateReply(app, 'd', { clicks });
  await tick(1300 + ADVANCE_TIMEOUT);
  assert.deepEqual(clicks, ['read:a', 'read:b', 'read:c'], 'and nothing more is clicked');
});

test('RT-114: a start that works in between resets the count, so two separate misses keep the label', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const a = addReplyWithId(app, 'a', { clicks });
  await primeAutoplay(app, a);
  await generateReply(app, 'b', { clicks }); // a miss
  await tick(1300 + ADVANCE_TIMEOUT + 100);
  await generateReply(app, 'c', { clicks }); // this one starts
  await tick(1300);
  assert.deepEqual(clicks, ['read:a', 'read:b', 'read:c']);
  await end(app, await app.loadClip('ra-2', undefined, { fromClick: false }));
  await tick(1300);
  await generateReply(app, 'd', { clicks }); // a miss again
  await tick(1300 + ADVANCE_TIMEOUT + 100);
  assert.equal(app.warnings.filter((w) => w.includes('the reply did not start')).length, 2);
  assert.notEqual(app.window.localStorage.getItem(LABEL_KEY), null, 'not two in a row');
  await generateReply(app, 'e', { clicks });
  await tick(1300);
  assert.ok(clicks.includes('read:e'), 'Autoplay still reads new replies');
});

test('RT-98/103: a reply queued behind a request that never answers is read when the wait is given up', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const a = addReplyWithId(app, 'a', { clicks });
  await primeAutoplay(app, a);
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-2', { fromClick: false });
  await generateReply(app, 'b', { clicks });
  await tick(1300);
  assert.deepEqual(clicks, ['read:a'], 'queued behind the request');
  await tick(60_000);
  assert.deepEqual(clicks, ['read:a', 'read:b']);
});

// A reply whose Read aloud is under "More actions", in a menu that opens
// `delay` ms after the click (on the page's clock) and closes on Escape
function addSlowMenuReply(app, id, clicks, delay) {
  const doc = app.window.document;
  const reply = addReplyWithId(app, id, { menu: true, clicks, withButton: false });
  const more = doc.createElement('button');
  more.setAttribute('aria-label', 'More actions');
  more.addEventListener('click', () => {
    clicks.push('more:' + id);
    app.window.setTimeout(() => {
      const panel = doc.createElement('div');
      panel.setAttribute('role', 'menu');
      panel.dataset.for = id;
      const item = doc.createElement('div');
      item.setAttribute('role', 'menuitem');
      item.setAttribute('aria-label', 'Read aloud');
      item.addEventListener('click', () => { clicks.push('read:' + id); panel.remove(); });
      panel.addEventListener('keydown', (e) => { if (e.key === 'Escape') panel.remove(); });
      panel.append(item);
      doc.body.append(panel);
    }, delay);
  });
  reply.toolbar.append(more);
  return reply;
}

test('RT-113: Close cancels an Autoplay menu click still in progress, and the menu it opened is closed', async (t) => {
  for (const closeWith of ['close', 'escape', 'none']) {
    const app = await loadTimed();
    t.after(app.close);
    const clicks = [];
    const a = addReplyWithId(app, 'a', { menu: true, clicks });
    a.trigger.click();
    app.window.document.querySelector('[role="menuitem"]').click();
    const audio = await app.loadClip('ra-1');
    app.$('.continuous-button').click();
    addSlowMenuReply(app, 'b', clicks, 300);
    clicks.length = 0;
    await end(app, audio); // the chain opens b's menu and waits for its item
    assert.deepEqual(clicks, ['more:b']);
    await tick(100);
    if (closeWith === 'close') app.$('.close-button').click();
    if (closeWith === 'escape') app.key(app.$('.play-pause-button'), 'Escape');
    await tick(1500);
    if (closeWith === 'none') {
      assert.deepEqual(clicks, ['more:b', 'read:b'], 'left alone, the item is clicked');
    } else {
      assert.deepEqual(clicks, ['more:b'], `nothing starts after ${closeWith}`);
      assert.equal(app.window.document.querySelector('[role="menu"]'), null, 'the menu is not left open');
      assert.ok(isHidden(app));
    }
    app.close();
  }
});

// ---- Two tabs (RT-104) ----

async function twoTabs(t, { channel = true } = {}) {
  const clock = virtualClock();
  const locks = sharedLocks();
  const hub = channelHub();
  const options = (tab) => ({ storage: PREFS_ON, clock, locks: locks.forTab(tab), ...(channel ? { BroadcastChannel: hub.BroadcastChannel } : {}) });
  const first = await loadTimed(options(1));
  const second = await loadTimed(options(2));
  t.after(first.close);
  t.after(second.close);
  return { first, second, locks, hub };
}

test('RT-104: a new reply in another tab waits while a clip the user started plays, and is read when it ends', async (t) => {
  const { first, second, locks, hub } = await twoTabs(t);
  const c1 = [];
  const c2 = [];
  const { audio } = await userListens(first, c1);
  assert.deepEqual(locks.holders(), ['1:shared'], 'the playing tab says so');
  await generateReply(second, 'b', { clicks: c2 });
  await tick(1300);
  assert.deepEqual(c2, [], 'it waits');
  await tick(20_000);
  assert.deepEqual(c2, [], 'for as long as the other tab plays');
  await end(first, audio);
  await tick(1000); // the first tab's player closes
  await tick(50);
  assert.deepEqual(c2, ['read:b'], 'read as soon as the other tab says it stopped');
  assert.deepEqual(locks.holders(), ['2:exclusive']);
  assert.deepEqual(hub.posted, [{ name: 'chatgpt-read-aloud-controls:tabs', data: 'free' }], 'one fixed word, nothing else');
});

test('RT-104: without BroadcastChannel the waiting tab finds out by asking again', async (t) => {
  const { first, second } = await twoTabs(t, { channel: false });
  const c1 = [];
  const c2 = [];
  const { audio } = await userListens(first, c1);
  await generateReply(second, 'b', { clicks: c2 });
  await tick(1300);
  await end(first, audio);
  await tick(1000);
  assert.deepEqual(c2, []);
  await tick(2100);
  assert.deepEqual(c2, ['read:b']);
});

test('RT-104: a new reply waits for a clip Autoplay started in another tab too; a user’s own click plays at once', async (t) => {
  const { first, second, locks } = await twoTabs(t);
  const c1 = [];
  const c2 = [];
  await generateReply(first, 'x', { clicks: c1 });
  await tick(1300);
  assert.deepEqual(c1, ['read:x']);
  const audio1 = await first.loadClip('ra-1', undefined, { fromClick: false });
  assert.deepEqual(locks.holders(), ['1:exclusive']);
  await generateReply(second, 'b', { clicks: c2 });
  await tick(1300);
  assert.deepEqual(c2, [], 'the second tab waits');

  // The user's own click in the second tab is not held back by any of this
  const own = addReplyWithId(second, 'own', { clicks: c2 });
  own.trigger.click();
  const audio2 = await second.loadClip('ra-9');
  assert.deepEqual(c2, ['read:own']);
  assert.equal(audio2.paused, false, 'it plays at once');
  assert.ok(!isHidden(second));
  await tick(3000);
  assert.deepEqual(c2, ['read:own'], 'the waiting reply does not cut into it');
  // When the first tab stops, the second (still playing) takes the lock, so a
  // third tab would wait for it
  await end(first, audio1);
  await tick(2200);
  assert.deepEqual(locks.holders(), ['2:shared']);
  // ...and the waiting reply is read when the second tab's own clip ends
  await end(second, audio2);
  assert.deepEqual(c2, ['read:own', 'read:b']);
});

test('RT-104: the waiting reply is dropped by Autoplay off or a chat switch, and is then never read', async (t) => {
  for (const how of ['autoplay off', 'chat switch']) {
    const { first, second } = await twoTabs(t);
    const c2 = [];
    const { audio } = await userListens(first, []);
    const reply = await generateReply(second, 'b', { clicks: c2 });
    await tick(1300);
    if (how === 'autoplay off') {
      // (turned off in the first tab; the second hears of it through storage)
      const off = JSON.stringify({ speed: 1, volume: 1, muted: false, continuous: false, followAlong: true });
      second.window.localStorage.setItem('chatgpt-read-aloud-controls:prefs', off);
      second.window.dispatchEvent(new second.window.StorageEvent('storage', { key: 'chatgpt-read-aloud-controls:prefs' }));
      second.window.localStorage.setItem('chatgpt-read-aloud-controls:prefs', PREFS_ON['chatgpt-read-aloud-controls:prefs']);
      second.window.dispatchEvent(new second.window.StorageEvent('storage', { key: 'chatgpt-read-aloud-controls:prefs' }));
    } else {
      second.window.history.pushState({}, '', '/c/another');
      reply.turn.remove();
      addReplyWithId(second, 'old', { clicks: c2 });
      await tick(1300);
      // back again: the reply is on the page once more, but it is no longer waiting
      second.window.history.pushState({}, '', '/c/test');
      second.window.document.body.insertBefore(reply.turn, second.player());
      await tick(1300);
    }
    await end(first, audio);
    await tick(6000);
    assert.deepEqual(c2, [], how);
    first.close();
    second.close();
  }
});

test('RT-104/132: a closed tab lets a waiting reply start; a pause never does, and only holds the turn for 30 s', async (t) => {
  // closed (or crashed): the browser releases its lock; the tab says nothing
  let tabs = await twoTabs(t);
  let c2 = [];
  await userListens(tabs.first, []);
  await generateReply(tabs.second, 'b', { clicks: c2 });
  await tick(1300);
  assert.deepEqual(c2, []);
  tabs.locks.dropTab(1);
  await tick(2100);
  assert.deepEqual(c2, ['read:b'], 'closed tab');
  tabs.first.close();
  tabs.second.close();

  // paused
  tabs = await twoTabs(t);
  c2 = [];
  const { audio } = await userListens(tabs.first, []);
  await generateReply(tabs.second, 'b', { clicks: c2 });
  await tick(1300);
  audio.pause();
  await tick(29_000);
  assert.deepEqual(c2, [], 'a short pause keeps the turn');
  assert.deepEqual(tabs.locks.holders(), ['1:shared']);
  await tick(1500);
  assert.deepEqual(tabs.locks.holders(), [], 'after 30 s paused the turn is free');
  await tick(5000);
  assert.deepEqual(c2, [], 'but the pause does not make the other tab speak');
  await generateReply(tabs.second, 'c', { clicks: c2 }); // asked for since
  await tick(1300);
  assert.deepEqual(c2, ['read:c'], 'a later reply is read as usual');
  await tabs.second.loadClip('ra-5', undefined, { fromClick: false });
  // The first tab plays on (the user's own action): it plays, and takes the
  // lock back only once the other tab has finished
  await audio.play();
  await tick(1500);
  assert.equal(audio.paused, false);
  assert.deepEqual(tabs.locks.holders(), ['2:exclusive']);
});

test('RT-104/112: the lock is released when the clip fails, is "no longer in memory", or the player closes', async (t) => {
  for (const ending of ['media error', 'evicted', 'load failure', 'close']) {
    const locks = sharedLocks();
    const app = await loadTimed({ storage: PREFS_ON, locks: locks.forTab(1) });
    t.after(app.close);
    const reply = addReplyWithId(app, 'a');
    reply.trigger.click();
    if (ending === 'load failure') {
      await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-1', { fromClick: true });
      assert.deepEqual(locks.holders(), ['1:shared'], 'held while it loads');
      await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-1', { reason: 'error' });
    } else {
      const audio = await app.loadClip('ra-1');
      assert.deepEqual(locks.holders(), ['1:shared']);
      if (ending === 'media error') failWith(audio);
      if (ending === 'evicted') await app.send('REPLAY_UNAVAILABLE', 'ra-2');
      if (ending === 'close') app.$('.close-button').click();
    }
    await tick(50);
    assert.deepEqual(locks.holders(), [], ending);
    await tick(3000);
    assert.deepEqual(locks.holders(), [], `${ending}: and not taken again`);
    app.close();
  }
});

test('RT-104: with Autoplay off no lock is asked for, and without Web Locks (or when it fails) a new reply is read as before', async (t) => {
  const locks = sharedLocks();
  let app = await loadTimed({ locks: locks.forTab(1) }); // Autoplay off
  t.after(app.close);
  const reply = addReplyWithId(app, 'a');
  reply.trigger.click();
  await app.loadClip('ra-1');
  await tick(3000);
  assert.equal(locks.requests(), 0);
  app.close();

  const broken = { request: () => Promise.reject(new Error('locks are unavailable here')) };
  for (const manager of [undefined, broken, {}]) {
    app = await loadTimed({ storage: PREFS_ON, locks: manager });
    t.after(app.close);
    const clicks = [];
    await generateReply(app, 'b', { clicks });
    await tick(1300);
    assert.deepEqual(clicks, ['read:b']);
    app.close();
  }
});

test('RT-104: a clip the user starts while the lock is still being asked for is not cut into when the answer comes', async (t) => {
  const locks = sharedLocks();
  const app = await loadTimed({ storage: PREFS_ON, locks: locks.forTab(1) });
  t.after(app.close);
  const clicks = [];
  const answer = locks.slow();
  await generateReply(app, 'b', { clicks });
  await tick(1300); // the new reply asks for the lock; no answer yet
  assert.deepEqual(clicks, []);
  const own = addReplyWithId(app, 'own', { clicks });
  own.trigger.click();
  const audio = await app.loadClip('ra-1'); // the user starts another reply meanwhile
  answer();
  await tick(100);
  assert.deepEqual(clicks, ['read:own'], 'the granted lock does not start the new reply over it');
  assert.equal(audio.paused, false);
  await tick(1600);
  assert.deepEqual(locks.holders(), ['1:shared'], 'one lock, for the clip that is playing');
  await end(app, audio);
  assert.deepEqual(clicks, ['read:own', 'read:b'], 'it is read when that clip ends');
});

test('RT-104: Try again is the user’s own click: it presses Read aloud at once, whatever another tab is playing', async (t) => {
  const { first, second, locks } = await twoTabs(t);
  await generateReply(first, 'x', { clicks: [] });
  await tick(1300);
  await first.loadClip('ra-1', undefined, { fromClick: false });
  assert.deepEqual(locks.holders(), ['1:exclusive'], 'the first tab is auto-reading');
  const clicks = [];
  const reply = addReplyWithId(second, 'm1', { clicks });
  await failedClip(second, reply);
  second.$(RETRY).click();
  await tick(250);
  assert.deepEqual(clicks, ['read:m1'], 'pressed without waiting for the other tab');
  await second.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-2', { fromClick: true });
  const audio = second.addAudio('ra-2');
  await second.send('SYNTHESIZE_REQUEST_COMPLETED', 'ra-2');
  assert.equal(audio.paused, false);
});

test("Try again: ChatGPT's Stop pressed on its way does not let a queued or new reply start in the middle of the attempt", async (t) => {
  const locks = sharedLocks();
  const app = await loadTimed({ storage: PREFS_ON, locks: locks.forTab(1) });
  t.after(app.close);
  const clicks = [];
  const reply = addReplyWithId(app, 'm1');
  // ChatGPT's control toggles: Read aloud -> Stop while it reads, and back (late)
  const pressed = [];
  reply.trigger.addEventListener('click', () => {
    const label = reply.trigger.getAttribute('aria-label');
    pressed.push(label);
    if (label === 'Read aloud') reply.trigger.setAttribute('aria-label', 'Stop');
    else app.window.setTimeout(() => { reply.trigger.setAttribute('aria-label', 'Read aloud'); }, 2800);
  });
  reply.trigger.click();
  const audio = await streamClip(app);
  setBuffered(audio, 12);
  audio.currentTime = 12;
  await tick(1600);
  await generateReply(app, 'b', { clicks }); // a new reply, queued behind the clip
  await tick(1300);
  assert.deepEqual(clicks, []);
  fire(app, audio, 'waiting');
  await tick(21_000); // the audio stopped arriving
  assert.ok(visible(app, NOTICE_RETRY), 'Try again is offered');
  pressed.length = 0;
  app.$(NOTICE_RETRY).click();
  await tick(50);
  assert.deepEqual(pressed, ['Stop']);
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-1', { aborted: true }); // ChatGPT cancels its request
  await generateReply(app, 'c', { clicks }); // another reply finishes meanwhile
  await tick(2300); // long enough for it to be found, and for the Stop click to age
  assert.deepEqual(pressed, ['Stop'], 'Read aloud is not back yet: the attempt is still under way');
  assert.deepEqual(clicks, [], 'nothing else is started in the middle of it');
  assert.deepEqual(locks.holders(), ['1:shared'], 'and other tabs go on waiting for this one');
  await tick(400);
  assert.deepEqual(pressed, ['Stop', 'Read aloud'], 'the reply is started again');
  assert.deepEqual(clicks, [], 'and still nothing else');
  // The retried clip plays; the replies that waited are read after it, in page order
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-2', { fromClick: true });
  const again = app.addAudio('ra-2');
  await app.send('SYNTHESIZE_REQUEST_COMPLETED', 'ra-2');
  await tick(ADVANCE_TIMEOUT);
  assert.deepEqual(clicks, [], 'not while it plays either');
  await end(app, again);
  assert.deepEqual(clicks, ['read:b']);
});

test('Try again: if the attempt gives up after its Stop, the reply that was queued is read then', async (t) => {
  const app = await loadTimed({ storage: PREFS_ON });
  t.after(app.close);
  const clicks = [];
  const reply = addReplyWithId(app, 'm1');
  reply.trigger.addEventListener('click', () => reply.trigger.setAttribute('aria-label', 'Stop')); // and Read aloud never comes back
  reply.trigger.click();
  const audio = await streamClip(app);
  setBuffered(audio, 12);
  audio.currentTime = 12;
  await tick(1600);
  // (a reply with its Read aloud under another label, so only the queue can reach it)
  await generateReply(app, 'b', { clicks });
  await tick(1300);
  fire(app, audio, 'waiting');
  await tick(21_000);
  app.$(NOTICE_RETRY).click();
  await tick(50);
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-1', { aborted: true });
  assert.deepEqual(clicks, [], 'kept through the Stop that Try again pressed');
  await tick(10_000); // Read aloud never comes back: the attempt gives up
  assert.ok(app.warnings.some((w) => w.includes('Try again:')));
  assert.deepEqual(clicks, ['read:b'], 'the queued reply is not left stranded');
});

// ---- RT-107: a browser that refuses to start playback ----

test('RT-107: when the browser blocks autoplay, the player opens paused and its play button (and the shortcut) start the clip', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const errors = [];
  app.window.console.error = (...args) => errors.push(args.join(' '));
  app.autoplay.blocked = true;
  const audio = await app.loadClip();
  assert.equal(audio.paused, true, 'playback did not start');
  assert.ok(app.player().classList.contains('visible') && !app.player().classList.contains('disabled'), 'the player is open and usable');
  assert.ok(!app.shown('.error-message'), 'a blocked start is not an error');
  const button = app.$('.play-pause-button');
  assert.equal(button.disabled, false);
  assert.ok(!button.closest('[inert]'), 'reachable');
  assert.equal(app.$('.play-icon').style.display, 'block', 'it shows Play');

  // Still refused (no gesture yet, e.g. a shortcut from the worker): nothing
  // breaks, it stays paused, and no error is shown
  assert.equal(await app.command('play-pause'), true);
  await tick(20);
  assert.equal(audio.paused, true);
  assert.equal(errors.length, 1, 'one local console line');
  assert.ok(!app.shown('.error-message'));

  // The user's click is a gesture: the browser lets it play
  app.autoplay.blocked = false;
  button.click();
  await tick(150);
  assert.equal(audio.paused, false, 'the play button works');
  assert.equal(app.$('.pause-icon').style.display, 'block');
  button.click();
  assert.equal(audio.paused, true);
});

// ---- PR 6: resume after a failure, Copy details, and the small leftovers ----

const places = (app) => app.posted.filter((m) => m.type === 'RESUME_PLACE').map(({ requestId, time }) => ({ requestId, time }));
const RESUMED = 'Resumed near where it stopped';
// A reply's read-aloud that streamed in, reached `at` seconds and then broke
// off with nothing more to play: the error is on show
async function cutShortAt(app, reply, at, { requestId = 'ra-1', resumed = false, before } = {}) {
  reply.trigger.click();
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', requestId, { fromClick: true, ...(resumed ? { resumed: true } : {}) });
  const audio = app.addAudio(requestId);
  audio.dataset.streaming = 'true';
  await app.send('SYNTHESIZE_REQUEST_STREAMING', requestId);
  await before?.(audio);
  setBuffered(audio, at);
  audio.currentTime = at;
  await app.send('SYNTHESIZE_REQUEST_FAILED', requestId, { reason: 'error', buffered: true });
  assert.ok(app.shown('.error-message'), 'the error is on show');
  return audio;
}

test('resume: a clip that broke off partway leaves a place a few seconds earlier, at a phrase start when one is known', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const reply = addReplyWithId(app, 'm1');
  await cutShortAt(app, reply, 40);
  assert.deepEqual(places(app), [{ requestId: 'ra-1', time: 35 }], 'five seconds before where the audio stopped');

  // With pauses known, the nearest phrase start at or before that, never later
  const second = await loadPlayer();
  t.after(second.close);
  await cutShortAt(second, addReplyWithId(second, 'm1'), 40, {
    before: () => second.send('PAUSES_PARTIAL', 'ra-1', { to: 39, pauses: [[20, 20.5], [33, 33.6], [36, 36.4], [38, 38.5]] }),
  });
  assert.deepEqual(places(second), [{ requestId: 'ra-1', time: 33.55 }], 'the phrase that starts before the five seconds, not the ones after');

  // A phrase start in the first two seconds is not a place: the time is used
  const third = await loadPlayer();
  t.after(third.close);
  await cutShortAt(third, addReplyWithId(third, 'm1'), 8, {
    before: () => third.send('PAUSES_PARTIAL', 'ra-1', { to: 7.5, pauses: [[0.8, 1.2]] }),
  });
  assert.deepEqual(places(third), [{ requestId: 'ra-1', time: 3 }], 'not dropped because a phrase starts near the beginning');
});

test('resume: no place for the first few seconds, for a clip that never played, or when the reply cannot be told', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const reply = addReplyWithId(app, 'm1');
  await cutShortAt(app, reply, 6);
  assert.deepEqual(places(app), [], 'six seconds in: starting over loses nothing');
  await failedClip(app, reply, { requestId: 'ra-2' });
  assert.deepEqual(places(app), [], 'failed while loading');

  // A request no click on a reply explains
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-3', { fromClick: false });
  const audio = app.addAudio('ra-3');
  audio.dataset.streaming = 'true';
  await app.send('SYNTHESIZE_REQUEST_STREAMING', 'ra-3');
  setBuffered(audio, 40);
  audio.currentTime = 40;
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-3', { reason: 'error', buffered: true });
  assert.deepEqual(places(app), [], 'no reply to resume in');

  // The user moved to another chat while it played out
  reply.trigger.click();
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-4', { fromClick: true });
  const other = app.addAudio('ra-4');
  other.dataset.streaming = 'true';
  await app.send('SYNTHESIZE_REQUEST_STREAMING', 'ra-4');
  setBuffered(other, 40);
  other.currentTime = 40;
  app.window.history.pushState({}, '', '/c/another-chat');
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-4', { reason: 'error', buffered: true });
  assert.deepEqual(places(app), [], 'another chat');
});

test('resume: the place is kept through a second failure, and moves only once the new clip has played on', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const reply = addReplyWithId(app, 'm1');
  await cutShortAt(app, reply, 40);
  // Try again: ChatGPT asks again, and the interceptor says it resumes
  app.$(RETRY).click();
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-2', { fromClick: true, resumed: true });
  assert.deepEqual(places(app), [{ requestId: 'ra-1', time: 35 }], 'nothing more is sent while it loads');
  // ...and that request fails before anything could play
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-2', { reason: 'offline' });
  assert.deepEqual(places(app).at(-1), { requestId: 'ra-2', time: 35 }, 'the same place, for the next try');

  // Third try: attached at the place, still waiting for audio there, when it breaks
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-3', { fromClick: true, resumed: true });
  const waiting = app.addAudio('ra-3');
  waiting.dataset.streaming = 'true';
  waiting.dataset.resumed = 'true';
  waiting.currentTime = 35;
  setBuffered(waiting, 12);
  await app.send('SYNTHESIZE_REQUEST_STREAMING', 'ra-3');
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-3', { reason: 'error', buffered: true });
  assert.ok(app.shown('.error-message'), 'nothing to play at the place: the error shows at once');
  assert.deepEqual(places(app).at(-1), { requestId: 'ra-3', time: 35 }, 'not five seconds earlier each time');

  // Fourth try: it plays on from the place to 90 s, then breaks: a new place
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-4', { fromClick: true, resumed: true });
  const played = app.addAudio('ra-4');
  played.dataset.streaming = 'true';
  played.currentTime = 35;
  await app.send('SYNTHESIZE_REQUEST_STREAMING', 'ra-4');
  setBuffered(played, 90);
  played.currentTime = 90;
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-4', { reason: 'error', buffered: true });
  assert.deepEqual(places(app).at(-1), { requestId: 'ra-4', time: 85 });

  // Fifth: the user went back to the start (Home), and it broke at 4 s: no place
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-5', { fromClick: true, resumed: true });
  const restarted = app.addAudio('ra-5');
  restarted.dataset.streaming = 'true';
  restarted.currentTime = 85;
  await app.send('SYNTHESIZE_REQUEST_STREAMING', 'ra-5');
  setBuffered(restarted, 4);
  restarted.currentTime = 4;
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-5', { reason: 'error', buffered: true });
  assert.deepEqual(places(app).at(-1), { requestId: 'ra-5', time: undefined }, 'the user\u2019s own seek wins: forgotten');
});

test('resume: the place is forgotten on Close, a different reply, a completed clip, and a chat change', async (t) => {
  const forgotten = (app) => places(app).at(-1).time === undefined;
  const setup = async () => {
    const app = await loadPlayer();
    t.after(app.close);
    const reply = addReplyWithId(app, 'm1');
    const other = addReplyWithId(app, 'm2');
    await cutShortAt(app, reply, 40);
    assert.equal(places(app).length, 1);
    return { app, reply, other };
  };
  // Close
  let { app, other } = await setup();
  app.$('.close-button').click();
  assert.ok(forgotten(app), 'Close');
  assert.equal(places(app).length, 2);

  // A different reply (the interceptor does not say "resumed")
  ({ app, other } = await setup());
  other.trigger.click();
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-2', { fromClick: true });
  assert.ok(forgotten(app), 'a different reply');
  // ...so a failure of that one before it plays leaves nothing behind
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-2', { reason: 'error' });
  assert.equal(places(app).length, 2);

  // The resumed clip completes: a later failure cannot bring the old place back
  ({ app } = await setup());
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-2', { fromClick: true, resumed: true });
  app.addAudio('ra-2');
  await app.send('SYNTHESIZE_REQUEST_COMPLETED', 'ra-2');
  assert.ok(forgotten(app), 'completed');

  // A chat change, noticed while the error is on show
  ({ app } = await setup());
  app.window.history.pushState({}, '', '/c/another-chat');
  await until(() => forgotten(app), 'the place to be forgotten after the chat changed');
  app.window.history.pushState({}, '', '/c/test'); // and back: still forgotten
  await tick(1200);
  assert.equal(places(app).length, 2, 'coming back does not restore it');
});

test('resume: from "The audio stopped arriving", Try again keeps the place although ChatGPT\u2019s Stop closes the player on the way', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const clock = jumpableClock(app);
  const reply = addReplyWithId(app, 'm1');
  reply.trigger.click();
  const audio = await streamClip(app);
  setBuffered(audio, 50);
  audio.currentTime = 50;
  fire(app, audio, 'waiting');
  await until(() => BUFFERING.test(tipText(app)), 'Buffering');
  clock.advance(21_000);
  await until(() => /stopped arriving/.test(tipText(app)), 'the stalled notice');
  assert.deepEqual(places(app), [], 'a stall alone leaves no place');
  await until(() => visible(app, NOTICE_RETRY), 'Try again beside it');
  reply.clicks.length = 0;
  app.$(NOTICE_RETRY).click();
  assert.deepEqual(places(app), [{ requestId: 'ra-1', time: 45 }], 'the place is taken as the button is pressed');
  // ChatGPT's control reads Read aloud here, and pressing it sends the request
  // at once: the place, which travels as a message, must get there first
  assert.deepEqual(reply.clicks, [], 'not pressed in the same turn');
  await until(() => reply.clicks.length === 1, 'the press, a step later');
  // ChatGPT's own Stop (a step of Try again) aborts the stalled request
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-1', { aborted: true });
  assert.equal(places(app).length, 1, 'not forgotten by the automatic close');
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-2', { fromClick: true, resumed: true });
  assert.equal(places(app).length, 1);

  // The user pressing ChatGPT's Stop themselves is a Stop: nothing to resume
  const plain = await loadPlayer();
  t.after(plain.close);
  const plainReply = addReplyWithId(plain, 'm1');
  plainReply.trigger.click();
  const second = await streamClip(plain);
  setBuffered(second, 50);
  second.currentTime = 30;
  await plain.send('SYNTHESIZE_REQUEST_FAILED', 'ra-1', { aborted: true });
  assert.deepEqual(places(plain), []);
});

test('resume: the player says that playback resumed, once it plays, and only for a clip the interceptor marked', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const reply = addReplyWithId(app, 'm1');
  await cutShortAt(app, reply, 40);
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-2', { fromClick: true, resumed: true });
  const audio = app.addAudio('ra-2');
  audio.dataset.streaming = 'true';
  audio.dataset.resumed = 'true';
  audio.currentTime = 35;
  setBuffered(audio, 10); // the audio has not reached the place yet
  Object.defineProperty(audio, 'readyState', { configurable: true, get: () => 1 });
  await app.send('SYNTHESIZE_REQUEST_STREAMING', 'ra-2');
  await until(() => BUFFERING.test(tipText(app)), 'Buffering while it waits at the place');
  assert.equal(app.$('.current-time').textContent, '0:35', 'the place is on show while it waits');
  assert.notEqual(statusText(app), RESUMED, 'not announced before anything plays');
  // The audio arrives and playback starts
  setBuffered(audio, 60);
  fire(app, audio, 'playing');
  await until(() => statusText(app) === RESUMED, 'the announcement');
  assert.equal(tipText(app), RESUMED, 'and it is on screen too');
  // The skip back button still works from there
  app.$('.skip-backward').click();
  assert.equal(audio.currentTime, 25);

  // A clip that is not marked (not resumed, or shorter than the place) says nothing
  const plain = await loadPlayer();
  t.after(plain.close);
  await cutShortAt(plain, addReplyWithId(plain, 'm1'), 40);
  await plain.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-2', { fromClick: true, resumed: true });
  const unmarked = plain.addAudio('ra-2');
  unmarked.dataset.streaming = 'true';
  await plain.send('SYNTHESIZE_REQUEST_STREAMING', 'ra-2');
  await tick(350);
  assert.notEqual(statusText(plain), RESUMED);
  assert.notEqual(tipText(plain), RESUMED);

  // Marked, but the clip turned out shorter than the place while it waited:
  // the interceptor took the mark back and plays it from its start
  const short = await loadPlayer();
  t.after(short.close);
  await cutShortAt(short, addReplyWithId(short, 'm1'), 40);
  await short.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-2', { fromClick: true, resumed: true });
  const shorter = short.addAudio('ra-2');
  shorter.dataset.streaming = 'true';
  shorter.dataset.resumed = 'true';
  shorter.currentTime = 35;
  setBuffered(shorter, 10);
  Object.defineProperty(shorter, 'readyState', { configurable: true, get: () => 1 });
  await short.send('SYNTHESIZE_REQUEST_STREAMING', 'ra-2');
  await until(() => BUFFERING.test(tipText(short)), 'Buffering while it waits');
  delete shorter.dataset.resumed;
  shorter.currentTime = 0;
  fire(short, shorter, 'playing');
  await tick(350);
  assert.notEqual(statusText(short), RESUMED);
  assert.notEqual(tipText(short), RESUMED);
});

test('Home and the backward keys work on the progress slider while a clip is still streaming in', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const audio = await streamClip(app);
  Object.defineProperty(audio, 'duration', { configurable: true, get: () => Infinity });
  audio.currentTime = 35;
  app.key(app.$('.progress-bar'), 'ArrowLeft');
  assert.equal(audio.currentTime, 30);
  app.key(app.$('.progress-bar'), 'PageDown');
  assert.equal(audio.currentTime, 20);
  app.key(app.$('.progress-bar'), 'End');
  app.key(app.$('.progress-bar'), 'ArrowRight');
  assert.equal(audio.currentTime, 20, 'forward keys still wait for the length');
  app.key(app.$('.progress-bar'), 'Home');
  assert.equal(audio.currentTime, 0, 'Home starts over');
});

// ---- Copy details ----

const COPY = '.error-message .copy-details';
const clipboardOf = (app, { fails = false } = {}) => {
  const written = [];
  Object.defineProperty(app.window.navigator, 'clipboard', {
    configurable: true,
    value: { writeText: (text) => (fails ? Promise.reject(new Error('NotAllowedError')) : (written.push(text), Promise.resolve())) },
  });
  return written;
};
const brands = (app, list) => Object.defineProperty(app.window.navigator, 'userAgentData', { configurable: true, value: { brands: list } });

test('Copy details: the error offers a small action that copies the console line plus the browser', async (t) => {
  const app = await loadPlayer({ version: '1.2.3' });
  t.after(app.close);
  brands(app, [{ brand: 'Not_A Brand', version: '8' }, { brand: 'Chromium', version: '131' }, { brand: 'Google Chrome', version: '131' }]);
  const written = clipboardOf(app);
  const reply = addReplyWithId(app, 'm1');
  reply.trigger.click();
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-1', { fromClick: true });
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-1', {
    reason: 'error',
    error: 'Audio download interrupted: TypeError: https://chatgpt.com/secret',
    details: { stage: 'download', status: 200, cause: 'TypeError', seconds: 8.1, bytes: 500 },
  });
  assert.ok(visible(app, COPY));
  assert.equal(app.$(COPY).textContent, 'Copy details');
  assert.equal(app.$(COPY).tagName, 'BUTTON');
  assert.ok(visible(app, RETRY), 'beside Try again, not instead of it');
  app.$(COPY).focus();
  app.$(COPY).click();
  await tick();
  assert.deepEqual(written, [
    '[ChatGPT Read Aloud Controls] read-aloud failed: stage=download status=200 cause=TypeError after=8.1s bytes=500 v1.2.3 browser=Google-Chrome/131',
  ]);
  assert.equal(app.$(COPY).textContent, 'Copied', 'it says so');
  assert.equal(statusText(app), 'Copied', 'to a screen reader too');
  assert.equal(app.window.document.activeElement, app.$(COPY), 'focus stays on the action');
  assert.ok(!written[0].includes('secret') && !written[0].includes('m1') && !written[0].includes('ra-1'), 'no URL, message id or request id');
});

test('Copy details: only known codes and plain numbers from a page message reach the copied line', async (t) => {
  const app = await loadPlayer({ version: '1.2.3' });
  t.after(app.close);
  const written = clipboardOf(app);
  const copied = async (details, requestId) => {
    await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', requestId);
    await app.send('SYNTHESIZE_REQUEST_FAILED', requestId, { reason: 'error', details });
    app.$(COPY).click();
    await tick();
    return written.at(-1);
  };
  assert.equal(
    await copied({ stage: 'download', status: '200 https://evil.example', cause: 'visit evil.example', seconds: 'soon', bytes: -4 }, 'ra-1'),
    '[ChatGPT Read Aloud Controls] read-aloud failed: stage=download cause=other v1.2.3',
    'a known stage, everything else dropped or replaced',
  );
  assert.equal(
    await copied({ stage: 'Conversation Title', status: 200, cause: 'http', seconds: 1, bytes: 2 }, 'ra-2'),
    '[ChatGPT Read Aloud Controls] read-aloud failed: stage=request cause=unknown v1.2.3',
    'an unknown stage: nothing of the message is used',
  );
  assert.equal(
    await copied({ stage: 'response', status: 99999, cause: 'UnheardOfError', seconds: Infinity, bytes: 1.5 }, 'ra-3'),
    '[ChatGPT Read Aloud Controls] read-aloud failed: stage=response cause=other v1.2.3',
  );
  for (const details of [undefined, null, 'stage=download', 7, []]) {
    assert.equal(await copied(details, 'ra-4'), '[ChatGPT Read Aloud Controls] read-aloud failed: stage=request cause=unknown v1.2.3');
  }
  assert.equal(
    await copied({ stage: 'response', status: 429, cause: 'http', seconds: 0.26, bytes: 0 }, 'ra-5'),
    '[ChatGPT Read Aloud Controls] read-aloud failed: stage=response status=429 cause=http after=0.3s bytes=0 v1.2.3',
  );
});

test('Copy details: errors the player finds itself have a line too', async (t) => {
  const app = await loadPlayer({ version: '1.2.3' });
  t.after(app.close);
  const written = clipboardOf(app);
  const copy = async () => {
    app.$(COPY).click();
    await tick();
    return written.at(-1);
  };
  await app.send('REPLAY_UNAVAILABLE', 'ra-1');
  assert.equal(await copy(), '[ChatGPT Read Aloud Controls] read-aloud failed: stage=replay cause=unavailable v1.2.3');
  const audio = await app.loadClip('ra-2', { duration: 30 });
  failWith(audio, 3);
  await tick();
  assert.equal(await copy(), '[ChatGPT Read Aloud Controls] read-aloud failed: stage=playback cause=media-error-3 v1.2.3');
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-3');
  await app.send('SYNTHESIZE_REQUEST_COMPLETED', 'ra-3'); // no element to attach to
  assert.equal(await copy(), '[ChatGPT Read Aloud Controls] read-aloud failed: stage=playback cause=not-attached v1.2.3');
  // A clip cut short carries the details of the download that broke
  const cut = await streamClip(app, 'ra-4');
  setBuffered(cut, 5);
  cut.currentTime = 5;
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-4', { reason: 'error', buffered: true, details: { stage: 'download', status: 200, cause: 'TypeError', seconds: 5.5, bytes: 9000 } });
  assert.equal(await copy(), '[ChatGPT Read Aloud Controls] read-aloud failed: stage=download status=200 cause=TypeError after=5.5s bytes=9000 v1.2.3');
});

test('Copy details: the browser comes from the browser itself, name and version only', async (t) => {
  const line = async (prepare) => {
    const app = await loadPlayer();
    t.after(app.close);
    prepare(app);
    const written = clipboardOf(app);
    await app.send('REPLAY_UNAVAILABLE', 'ra-1');
    app.$(COPY).click();
    await tick();
    return written[0];
  };
  const userAgent = (ua) => (app) => Object.defineProperty(app.window.navigator, 'userAgent', { configurable: true, get: () => ua });
  assert.match(await line((app) => brands(app, [{ brand: 'Chromium', version: '140' }, { brand: 'Not)A;Brand', version: '99' }])), / browser=Chromium\/140$/);
  assert.match(await line((app) => brands(app, [{ brand: 'Microsoft Edge', version: '139' }, { brand: 'Chromium', version: '139' }])), / browser=Microsoft-Edge\/139$/);
  assert.match(await line(userAgent('Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.7204.63 Mobile Safari/537.36')), / browser=Chrome\/138\.0\.7204\.63$/);
  assert.match(await line(userAgent('Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36 Edg/139.0.3405.86')), / browser=Edg\/139\.0\.3405\.86$/);
  assert.doesNotMatch(await line(userAgent('SomethingElse (https://example.com)')), /browser=/);
  // A brand is not trusted to be a plain name
  assert.match(await line((app) => brands(app, [{ brand: 'My <b>Browser</b> https://x.example/y', version: '1.2 beta' }])), / browser=My-b-Browser-b-https-x-example-y$/);
});

test('Copy details: a clipboard that refuses falls back to a selection copy, and fails quietly when that is refused too', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  clipboardOf(app, { fails: true });
  const errors = [];
  app.window.addEventListener('unhandledrejection', (event) => errors.push(event.reason));
  app.window.console.error = (...args) => errors.push(args.join(' '));
  await app.send('REPLAY_UNAVAILABLE', 'ra-1');
  const selected = [];
  app.window.document.execCommand = (command) => {
    const field = app.window.document.activeElement;
    selected.push([command, field.tagName, field.value]);
    return true;
  };
  app.$(COPY).focus();
  app.$(COPY).click();
  await tick(5);
  assert.deepEqual(selected, [['copy', 'TEXTAREA', '[ChatGPT Read Aloud Controls] read-aloud failed: stage=replay cause=unavailable']]);
  assert.equal(app.$(COPY).textContent, 'Copied');
  assert.equal(app.window.document.activeElement, app.$(COPY), 'focus is back on the action');
  assert.equal(app.window.document.querySelectorAll('textarea').length, 1, 'only the page\u2019s own field is left');

  // Nothing works: nothing happens, and nothing is thrown or logged
  const quiet = await loadPlayer();
  t.after(quiet.close);
  clipboardOf(quiet, { fails: true });
  quiet.window.addEventListener('unhandledrejection', (event) => errors.push(event.reason));
  quiet.window.console.error = (...args) => errors.push(args.join(' '));
  quiet.window.document.execCommand = () => {
    throw new Error('not allowed');
  };
  await quiet.send('REPLAY_UNAVAILABLE', 'ra-1');
  quiet.$(COPY).click();
  await tick(5);
  assert.equal(quiet.$(COPY).textContent, 'Copy details');
  assert.deepEqual(errors, []);
});

// ---- RT-99: a clip far too short for its reply ----

const SHORT_CLIP = /far shorter than its reply/;
async function clipFor(app, html, duration, requestId = 'ra-1', id = 'm1') {
  const reply = addReplyWithId(app, id);
  const body = app.window.document.createElement('div');
  body.innerHTML = html;
  reply.turn.prepend(body);
  reply.trigger.click();
  await app.loadClip(requestId, { duration });
  return reply;
}
const prose = (sentences) => `<p>${Array(sentences).fill('The quick brown fox jumps over the lazy dog near the river bank.').join(' ')}</p>`;

test('RT-99: a finished clip far too short for its reply\u2019s text gets one console line, with no text in it and no UI', async (t) => {
  const app = await loadPlayer({ version: '1.2.3' });
  t.after(app.close);
  const reply = await clipFor(app, prose(40), 6); // about 2,000 letters: over a minute at any pace
  const lines = app.warnings.filter((w) => SHORT_CLIP.test(w));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /stage=playback cause=short-clip seconds=6 expected-at-least=\d+ v1\.2\.3$/);
  assert.ok(!/fox|river/.test(lines[0]), 'never the text');
  assert.ok(!app.shown('.error-message'), 'no UI');
  assert.ok(!SHORT_CLIP.test(tipText(app)) && !SHORT_CLIP.test(statusText(app)));
  // The same reply again (a replay): not said twice
  reply.trigger.click();
  await app.loadClip('ra-2', { duration: 6 });
  assert.equal(app.warnings.filter((w) => SHORT_CLIP.test(w)).length, 1);
});

test('RT-99: no warning for a plausible clip, a short reply, code, or text without spaces', async (t) => {
  const quiet = async (html, duration, why) => {
    const app = await loadPlayer();
    t.after(app.close);
    await clipFor(app, html, duration);
    assert.deepEqual(app.warnings.filter((w) => SHORT_CLIP.test(w)), [], why);
  };
  await quiet(prose(40), 40, 'a fast but possible reading');
  await quiet(prose(5), 2, 'a short reply: too little text to judge');
  await quiet(`${prose(2)}<pre>${'const x = 1;\n'.repeat(400)}</pre>`, 6, 'code is not read out');
  await quiet(`${prose(2)}<table><tr><td>${'cell '.repeat(600)}</td></tr></table>`, 6, 'a table');
  // 400 ideographs take over a minute at a normal pace; 25 s is fast, not broken
  await quiet(`<p>${'茶は古代中国で始まりました。'.repeat(29)}</p>`, 25, 'Japanese, no spaces');
  await quiet(`<p>${'ชาเริ่มต้นในประเทศจีนโบราณและแพร่หลายไปทางตะวันตกในเวลาต่อมา'.repeat(20)}</p>`, 20, 'Thai, no spaces');
  // A request no click explains: there is no reply to compare with
  const app = await loadPlayer();
  t.after(app.close);
  addReplyWithId(app, 'm1').turn.insertAdjacentHTML('afterbegin', prose(40));
  await app.loadClip('ra-1', { duration: 6 }, { fromClick: false });
  assert.deepEqual(app.warnings.filter((w) => SHORT_CLIP.test(w)), []);
});

// ---- RT-118: a clip that started before the player was there ----

test('RT-118: a clip already playing when the player loads gets the player', async (t) => {
  const app = await loadPlayer({
    html: `<!DOCTYPE html><body><textarea id="composer"></textarea><audio id="${AUDIO_ID}" data-request-id="ra-3" data-streaming="true" src="blob:https://chatgpt.com/clip"></audio></body>`,
  });
  t.after(app.close);
  const audio = app.window.document.getElementById(AUDIO_ID);
  await until(() => app.player().classList.contains('visible') && !app.player().classList.contains('disabled'), 'the player to attach');
  audio.play();
  assert.equal(await app.command('play-pause'), true, 'shortcuts reach it');
  assert.equal(audio.paused, true);
  await app.send('SYNTHESIZE_REQUEST_COMPLETED', 'ra-3');
  assert.ok(!app.shown('.error-message'));
  app.$('.close-button').click();
  assert.deepEqual(cancels(app), ['ra-3'], 'Close stops it through the interceptor, as usual');
});

test('RT-118: a clip whose start the player missed is picked up when it starts playing, and nothing else ever is', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  // Clicked before the player loaded: the first message it sees is STREAMING
  const audio = app.addAudio('ra-1');
  audio.dataset.streaming = 'true';
  await app.send('SYNTHESIZE_REQUEST_STREAMING', 'ra-1');
  assert.ok(app.player().classList.contains('visible'), 'picked up');
  assert.equal(await app.command('play-pause'), true);
  assert.equal(audio.paused, true);
  // Closed by the user: a late COMPLETED for it must not bring it back
  app.$('.close-button').click();
  app.addAudio('ra-1'); // (the interceptor's element, in the instant before it is removed)
  await app.send('SYNTHESIZE_REQUEST_COMPLETED', 'ra-1');
  assert.ok(app.player().classList.contains('hidden'), 'a closed clip stays closed');
  assert.ok(!app.shown('.error-message'));

  // A message for a clip that is not on the page: nothing, and no error
  const empty = await loadPlayer();
  t.after(empty.close);
  await empty.send('SYNTHESIZE_REQUEST_STREAMING', 'ra-9');
  await empty.send('SYNTHESIZE_REQUEST_COMPLETED', 'ra-9');
  assert.ok(!empty.player().classList.contains('visible'));
  assert.ok(!empty.shown('.error-message'));
  // An element that is not ours to play (no blob), or an older one than a clip already seen
  empty.addAudio('ra-9', { src: 'https://example.com/other.mp3' });
  await empty.send('SYNTHESIZE_REQUEST_STREAMING', 'ra-9');
  assert.ok(!empty.player().classList.contains('visible'));
  await empty.loadClip('ra-12');
  empty.$('.close-button').click();
  empty.addAudio('ra-11');
  await empty.send('SYNTHESIZE_REQUEST_COMPLETED', 'ra-11');
  assert.ok(empty.player().classList.contains('hidden'), 'an older request is never picked up');
});

test('RT-119: when the interceptor replaced a broken stream with the whole clip, the player moves to the new element', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const stream = await streamClip(app);
  const whole = app.addAudio('ra-1', { duration: 30 }); // (removes the old element, as the interceptor does)
  assert.equal(stream.isConnected, false);
  await app.send('SYNTHESIZE_REQUEST_COMPLETED', 'ra-1');
  assert.ok(!app.shown('.error-message'));
  assert.equal(await app.command('play-pause'), true);
  assert.equal(whole.paused, true, 'the player now drives the new element');
  assert.equal(app.$('.total-time').textContent, '0:30');
});

// ---- Cut short: what the player says while the last audio plays out ----

test('cut short: the total time is what arrived, and Download does not promise to become available', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const audio = await streamClip(app);
  setBuffered(audio, 40);
  audio.currentTime = 10;
  assert.equal(app.$('.total-time').textContent, '–:––');
  assert.equal(app.$('.total-time').title, 'Calculating…');
  assert.ok(visible(app, '.download-button'));
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-1', { reason: 'error', buffered: true });
  assert.ok(!app.shown('.error-message'), 'still playing out');
  assert.equal(app.$('.total-time').textContent, '0:40', 'the length of the audio there is');
  assert.ok(!app.shown('.loading-spinner'), 'nothing is loading any more');
  assert.ok(!visible(app, '.download-button'), 'a download that will never come is not offered');
  // The next clip gets its Download button back
  await app.loadClip('ra-2');
  assert.ok(visible(app, '.download-button'));
  assert.equal(app.$('.download-button').getAttribute('aria-label'), 'Download audio (.aac)');
});

// ---- 1.11.0: skip length ----

const chooseSkip = (app, seconds) => app.$(`.skip-option[data-skip="${seconds}"]`).click();
const savedPrefs = (app) => JSON.parse(app.window.localStorage.getItem('chatgpt-read-aloud-controls:prefs') || '{}');

test('skip length: the choice drives the buttons, shortcuts, arrow keys and media skip keys, and is remembered', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const audio = await app.loadClip('ra-1', { duration: 300 });
  await tick(20);
  chooseSkip(app, 30);
  assert.equal(savedPrefs(app).skip, 30);
  const moves = [
    [() => app.$('.skip-forward').click(), 130],
    [() => app.$('.skip-backward').click(), 70],
    [() => app.command('forward'), 130],
    [() => app.command('rewind'), 70],
    [() => app.key(app.$('.play-pause-button'), 'ArrowRight'), 130],
    [() => app.mediaSession.handlers.seekbackward(), 70],
    [() => app.mediaSession.handlers.nexttrack(), 130], // no sentences here: it skips
  ];
  for (const [move, expected] of moves) {
    audio.currentTime = 100;
    await move();
    assert.equal(audio.currentTime, expected);
  }
  assert.equal(app.$('.skip-backward').title, 'Rewind 30 seconds (Alt+Shift+J)');
  assert.equal(app.$('.skip-forward').getAttribute('aria-label'), 'Forward 30 seconds');
  assert.equal(app.$('.skip-forward text').textContent, '30');
  await openShortcuts(app);
  assert.deepEqual(shortcutRows(app)[0], ['Rewind 30 seconds', 'Alt', 'Shift', 'J']);
  assert.ok(shortcutRows(app).some(([name]) => name === 'Skip 30 seconds while the player is focused'));
  // The next clip keeps it, and choosing a speed does not lose it
  app.$('.speed-option[data-speed="2"]').click();
  assert.equal(savedPrefs(app).skip, 30);
});

test('skip length: an unknown saved value means 10 seconds, and another tab\u2019s choice shows here', async (t) => {
  const KEY = 'chatgpt-read-aloud-controls:prefs';
  const app = await loadPlayer({ storage: { [KEY]: JSON.stringify({ skip: 7 }) } });
  t.after(app.close);
  const audio = await app.loadClip('ra-1', { duration: 300 });
  audio.currentTime = 100;
  await app.command('forward');
  assert.equal(audio.currentTime, 110);
  assert.equal(app.$('.skip-option[aria-checked="true"]').dataset.skip, '10');
  app.window.localStorage.setItem(KEY, JSON.stringify({ skip: 15 }));
  app.window.dispatchEvent(new app.window.StorageEvent('storage', { key: KEY }));
  assert.equal(app.$('.skip-option[aria-checked="true"]').dataset.skip, '15');
  assert.equal(app.$('.skip-backward').getAttribute('aria-label'), 'Rewind 15 seconds');
});

test('skip length: a 5-second skip only lands on a phrase that is close to it', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const audio = await app.loadClip('ra-1', { duration: 60 });
  await app.send('PAUSES', 'ra-1', { pauses: [[32, 32.6], [45.5, 46.05]] });
  chooseSkip(app, 5);
  audio.currentTime = 30;
  await app.command('forward'); // the pause at 32.6 is 2.4 s short of 35
  assert.equal(audio.currentTime, 35);
  audio.currentTime = 41;
  await app.command('forward');
  assert.ok(Math.abs(audio.currentTime - 46) < 0.01, `on the phrase: ${audio.currentTime}`);
});

test('skip length: arrow keys move the choice inside the menu, Escape closes only the menu', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const audio = await app.loadClip('ra-1', { duration: 300 });
  audio.currentTime = 100;
  app.$('.speed-button').click();
  const chosen = () => app.$('.skip-option[aria-checked="true"]');
  chosen().focus();
  app.key(chosen(), 'ArrowRight');
  assert.equal(savedPrefs(app).skip, 15);
  assert.equal(app.window.document.activeElement, chosen());
  assert.equal(chosen().tabIndex, 0);
  assert.equal(audio.currentTime, 100, 'the arrow did not also skip');
  assert.ok(app.$('.speed-selector').classList.contains('open'));
  app.key(chosen(), 'Escape');
  assert.ok(!app.$('.speed-selector').classList.contains('open'));
  assert.ok(!app.player().classList.contains('hidden'));
});

test('skip length: every language names each length, with its own digits and form of "seconds"', async () => {
  const root = new URL('../_locales/', import.meta.url);
  const seen = {};
  for (const lang of readdirSync(root)) {
    const messages = JSON.parse(readFileSync(new URL(`${lang}/messages.json`, root), 'utf8'));
    const app = await loadPlayer({ getMessage: (key) => messages[key]?.message ?? '' });
    seen[lang] = {};
    for (const seconds of [5, 15, 30]) {
      chooseSkip(app, seconds);
      const label = app.$('.skip-backward').getAttribute('aria-label');
      const digits = lang === 'fa' ? String(seconds).replace(/\d/g, (d) => '۰۱۲۳۴۵۶۷۸۹'[d]) : String(seconds);
      assert.ok(label.includes(digits) && !/10|۱۰/.test(label), `${lang}: ${label}`);
      seen[lang][seconds] = label;
    }
    app.close();
  }
  assert.equal(seen.ar[5], 'الرجوع 5 ثوانٍ');
  assert.equal(seen.ar[15], 'الرجوع 15 ثانية');
  assert.equal(seen.ro[30], 'Înapoi 30 de secunde');
  assert.equal(seen.lt[5], 'Atgal 5 sekundes');
  assert.equal(seen.lt[30], 'Atgal 30 sekundžių');
});

// ---- 1.11.0: previous / next reply ----

const dimmed = (app) => ['.reply-previous', '.reply-next'].map((q) => app.$(q).getAttribute('aria-disabled') === 'true');

test('previous / next reply: the buttons and shortcuts press the neighbouring reply\u2019s own Read aloud', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const [, b] = ['a', 'b', 'c'].map((id) => addReplyWithId(app, id, { clicks }));
  b.trigger.click();
  await app.loadClip('ra-1');
  b.trigger.setAttribute('aria-label', 'Stop'); // ChatGPT relabels it while it reads
  assert.deepEqual(dimmed(app), [false, false]);
  app.$('.reply-next').click();
  assert.deepEqual(clicks, ['read:b', 'read:c']);
  b.trigger.setAttribute('aria-label', 'Read aloud');
  await app.loadClip('ra-2');
  assert.deepEqual(dimmed(app), [false, true], 'nothing after the last reply');
  app.$('.reply-next').click();
  assert.equal(clicks.length, 2);
  assert.equal(await app.command('previous-reply'), true);
  assert.deepEqual(clicks, ['read:b', 'read:c', 'read:b']);
  await app.loadClip('ra-3');
  assert.equal(await app.command('next-reply'), true);
  assert.deepEqual(clicks.slice(3), ['read:c']);
});

test('previous / next reply: works when ChatGPT re-rendered the reply being read under another label', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const [a, b, c] = ['a', 'b', 'c'].map((id) => addReplyWithId(app, id, { clicks }));
  b.trigger.click();
  await app.loadClip('ra-1');
  for (const { turn } of [a, b, c]) turn.remove();
  for (const id of ['b', 'c', 'd']) addReplyWithId(app, id, { clicks, label: id === 'b' ? 'Stop' : 'Read aloud' });
  await app.command('next-reply');
  assert.deepEqual(clicks, ['read:b', 'read:c']);
});

test('previous / next reply: never a reply of another chat, hidden or switched to', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const a = addReplyWithId(app, 'a', { clicks });
  const before = addReplyWithId(app, 'before', { clicks });
  const after = addReplyWithId(app, 'after', { clicks });
  hideInWrapper(app, [before.turn]);
  hideInWrapper(app, [after.turn], { after: true });
  a.trigger.click();
  await app.loadClip('ra-1');
  assert.deepEqual(dimmed(app), [true, true]);
  await app.command('next-reply');
  await app.command('previous-reply');
  addReplyWithId(app, 'other', { clicks });
  app.window.history.pushState({}, '', '/c/other');
  await app.command('next-reply');
  assert.deepEqual(clicks, ['read:a']);
});

test('previous / next reply: opens the More actions menu when Read aloud lives there, once', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const a = addReplyWithId(app, 'a', { clicks, menu: true });
  addReplyWithId(app, 'b', { clicks, menu: true });
  a.trigger.click();
  app.window.document.querySelector('[role="menuitem"]').click();
  await app.loadClip('ra-1');
  app.$('.reply-next').click();
  await tick(2000);
  assert.deepEqual(clicks, ['more:a', 'read:a', 'more:b', 'read:b']);
});

test('previous / next reply: a press leaves the message box focused, and Autoplay goes on from the new reply', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const [a] = ['a', 'b', 'c', 'd'].map((id) => addReplyWithId(app, id, { clicks }));
  a.trigger.click();
  await app.loadClip('ra-1');
  app.$('.continuous-button').click();
  app.$('.reply-next').click();
  const box = app.window.document.getElementById('composer');
  box.focus();
  const audio = await app.loadClip('ra-2');
  await tick(300);
  assert.equal(app.window.document.activeElement, box);
  await end(app, audio);
  await tick(200);
  assert.deepEqual(clicks, ['read:a', 'read:b', 'read:c']);
});

test('previous / next reply: works while a reply is loading, and a double press starts one reply', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const [a] = ['a', 'b', 'c'].map((id) => addReplyWithId(app, id, { clicks }));
  a.trigger.click();
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-1', { fromClick: true });
  assert.ok(app.player().classList.contains('disabled'), 'still loading');
  assert.deepEqual(dimmed(app), [true, false]);
  app.$('.reply-next').click();
  app.$('.reply-next').click(); // no request for b yet: ignored
  assert.deepEqual(clicks, ['read:a', 'read:b']);
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-2', { fromClick: true });
  assert.equal(await app.command('next-reply'), true);
  assert.deepEqual(clicks, ['read:a', 'read:b', 'read:c']);
});

// ---- 1.12.0: failures keep their place in the queue, and tabs stay quiet ----

// Reply a streams with Autoplay on, b is queued behind it, and a's download
// breaks at 40 s with nothing more to play
async function failedWithQueue(app, clicks) {
  const reply = addReplyWithId(app, 'a', { clicks });
  reply.trigger.click();
  const audio = await streamClip(app);
  await tick(1600);
  await generateReply(app, 'b', { clicks });
  await tick(1300);
  setBuffered(audio, 40);
  audio.currentTime = 40;
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-1', { reason: 'error', buffered: true });
  await tick(50);
  return reply;
}

test('RT-126: a queued reply waits behind a failure that Try again can fix, and is read after the retried clip', async (t) => {
  const app = await loadTimed({ storage: PREFS_ON });
  t.after(app.close);
  const clicks = [];
  await failedWithQueue(app, clicks);
  await tick(10_000);
  assert.deepEqual(clicks, ['read:a'], 'nothing starts by itself');
  assert.ok(visible(app, RETRY), 'the error and Try again stay');
  assert.deepEqual(places(app).at(-1), { requestId: 'ra-1', time: 35 }, 'and so does the place');
  app.$(RETRY).click();
  await tick(200);
  assert.deepEqual(clicks, ['read:a', 'read:a']);
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-2', { fromClick: true, resumed: true });
  const again = app.addAudio('ra-2');
  await app.send('SYNTHESIZE_REQUEST_COMPLETED', 'ra-2');
  await end(app, again);
  await tick(1100);
  assert.deepEqual(clicks, ['read:a', 'read:a', 'read:b']);
});

test('RT-126: when Try again starts nothing, the queued reply is read then', async (t) => {
  const app = await loadTimed({ storage: PREFS_ON });
  t.after(app.close);
  const clicks = [];
  await failedWithQueue(app, clicks);
  app.$(RETRY).click();
  await tick(ADVANCE_TIMEOUT - 500);
  assert.deepEqual(clicks, ['read:a', 'read:a']);
  await tick(1000);
  assert.deepEqual(clicks, ['read:a', 'read:a', 'read:b']);
});

test('RT-126: a reply that finishes after the failure waits behind it too; Close drops it', async (t) => {
  const app = await loadTimed({ storage: PREFS_ON });
  t.after(app.close);
  const clicks = [];
  const reply = addReplyWithId(app, 'a', { clicks });
  await failedClip(app, reply);
  await tick(1600);
  clicks.length = 0;
  await generateReply(app, 'b', { clicks });
  await tick(5000);
  assert.deepEqual(clicks, []);
  assert.ok(visible(app, RETRY));
  app.$('.close-button').click();
  await tick(5000);
  assert.deepEqual(clicks, []);
});

test('the play/pause shortcut presses Try again while a failure offers it, and is not claimed otherwise', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const reply = addReplyWithId(app, 'm1');
  await failedClip(app, reply);
  reply.clicks.length = 0;
  assert.equal(await app.command('forward'), 'no reply', 'other shortcuts have nothing to act on');
  assert.equal(await app.command('play-pause'), true);
  assert.equal(await app.command('play-pause'), true, 'a second press while it is under way does no harm');
  await tick(300);
  assert.deepEqual(reply.clicks, ['read:m1']);
  await app.send('SYNTHESIZE_REQUEST_INTERCEPTED', 'ra-9', { fromClick: true });
  app.$('.close-button').click();
  assert.equal(await app.command('play-pause'), 'no reply', 'closed');
});

test('RT-130: a clip whose audio stopped arriving gives up its turn after 30 s', async (t) => {
  const { first, second, locks } = await twoTabs(t);
  const c2 = [];
  const reply = addReplyWithId(first, 'a');
  reply.trigger.click();
  const audio = await streamClip(first);
  setBuffered(audio, 12);
  audio.currentTime = 12;
  await tick(1600);
  await generateReply(second, 'b', { clicks: c2 });
  await tick(1300);
  fire(first, audio, 'waiting');
  await tick(21_000);
  assert.ok(visible(first, NOTICE_RETRY), 'the audio stopped arriving');
  assert.deepEqual(locks.holders(), ['1:shared']);
  assert.deepEqual(c2, []);
  await tick(31_000);
  assert.deepEqual(c2, ['read:b']);
});

test('RT-132: a reply asked for after the pause is read once the paused tab gives up its turn', async (t) => {
  const { first, second } = await twoTabs(t);
  const c2 = [];
  const { audio } = await userListens(first, []);
  audio.pause();
  await tick(5000);
  await generateReply(second, 'b', { clicks: c2 });
  await tick(1300);
  assert.deepEqual(c2, []);
  await tick(26_000);
  assert.deepEqual(c2, ['read:b']);
});

test('RT-131: two replies that finish while another tab plays are both read, in order', async (t) => {
  const { first, second } = await twoTabs(t);
  const c2 = [];
  const { audio } = await userListens(first, []);
  await generateReply(second, 'b', { clicks: c2 });
  await tick(1300);
  await generateReply(second, 'c', { clicks: c2 });
  await tick(1300);
  await end(first, audio);
  await tick(1100);
  assert.deepEqual(c2, ['read:b']);
  await end(second, await second.loadClip('ra-7'));
  await tick(1100);
  assert.deepEqual(c2, ['read:b', 'read:c']);
  await end(second, await second.loadClip('ra-8'));
  await tick(3000);
  assert.deepEqual(c2, ['read:b', 'read:c'], 'each once');
});

test('RT-131: a queued reply the user reads themselves is not read again', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const { audio } = await playingWithoutSource(app, clicks);
  const b = await generateReply(app, 'b', { clicks });
  await tick(1300);
  audio.pause();
  b.trigger.click();
  await end(app, await app.loadClip('ra-3'));
  await tick(3000);
  assert.deepEqual(clicks, ['read:a', 'read:b']);
});

test('RT-127: the place is known from the moment the download breaks, and follows the audio still playing', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const reply = addReplyWithId(app, 'm1');
  reply.trigger.click();
  const audio = await streamClip(app);
  setBuffered(audio, 180);
  audio.currentTime = 40;
  await app.send('SYNTHESIZE_REQUEST_FAILED', 'ra-1', { reason: 'error', buffered: true });
  assert.deepEqual(places(app), [{ requestId: 'ra-1', time: 35 }]);
  assert.ok(!app.shown('.error-message'), 'it plays on');
  await tick(3000);
  assert.equal(places(app).length, 1, 'not repeated while nothing moves');
  audio.currentTime = 100;
  await tick(300);
  assert.deepEqual(places(app).at(-1), { requestId: 'ra-1', time: 95 });
});

test('RT-135: a clip that plays again takes the error off the player', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const { audio } = await userListens(app, clicks, 'a');
  addReplyWithId(app, 'next', { clicks }); // its button starts nothing
  await end(app, audio);
  await tick(ADVANCE_TIMEOUT + 100);
  assert.ok(app.shown('.error-message'));
  Object.defineProperty(audio, 'ended', { configurable: true, value: false });
  assert.equal(await app.command('play-pause'), true);
  fire(app, audio, 'playing');
  assert.ok(!app.shown('.error-message'));
  await tick(6000);
  assert.ok(!isHidden(app));
});

test('the play/pause shortcut never presses Try again for an error that does not offer it', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const a = addReplyWithId(app, 'a');
  a.trigger.click();
  await app.loadClip('ra-1');
  app.$('.close-button').click();
  a.clicks.length = 0;
  await app.send('REPLAY_UNAVAILABLE', 'ra-2'); // a click on another reply, whose clip was dropped
  assert.ok(app.shown('.error-message'));
  assert.equal(await app.command('play-pause'), 'no reply');
  await tick(300);
  assert.deepEqual(a.clicks, []);
});

// Reply a, read to its end while the page is hidden, in a scroller whose view
// (600 px) its end is below: ChatGPT has not drawn what follows
async function endedWhileHidden(app, clicks, { before } = {}) {
  const doc = app.window.document;
  const box = doc.createElement('div');
  box.style.overflowY = 'auto';
  for (const [name, value] of [['scrollHeight', 5000], ['clientHeight', 600]]) Object.defineProperty(box, name, { value });
  box.getBoundingClientRect = () => ({ top: 0, bottom: 600, height: 600 });
  const place = (reply, bottom) => {
    box.append(reply.turn);
    for (const el of [reply.turn, ...reply.turn.querySelectorAll('*')]) el.getBoundingClientRect = () => ({ top: bottom - 100, bottom, height: 100 });
    return reply;
  };
  app.player().before(box);
  const { reply, audio } = await userListens(app, clicks, 'a');
  place(reply, 700);
  before?.({ box, place });
  let hidden = true;
  Object.defineProperty(doc, 'hidden', { configurable: true, get: () => hidden });
  await end(app, audio);
  return { box, place, show: () => { hidden = false; } };
}
const userPrompt = (app) => {
  const prompt = app.window.document.createElement('div');
  prompt.setAttribute('data-message-author-role', 'user');
  return prompt;
};

test('Autoplay in a hidden page waits for a reply that is not drawn, and goes on when the page is back', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  const { place, show } = await endedWhileHidden(app, clicks);
  await tick(10_000);
  assert.ok(!isHidden(app), 'it has not closed');
  assert.deepEqual(clicks, ['read:a']);
  show();
  place(addReplyWithId(app, 'b', { clicks }), 900);
  await tick(1100);
  assert.deepEqual(clicks, ['read:a', 'read:b']);
});

test('RT-132: a pause elsewhere does not start a tab that was waiting for its page to be shown', async (t) => {
  const { first, second } = await twoTabs(t);
  const c2 = [];
  const { place, show } = await endedWhileHidden(second, c2);
  const { audio } = await userListens(first, []);
  show();
  place(addReplyWithId(second, 'b', { clicks: c2 }), 900);
  await tick(5000);
  assert.deepEqual(c2, ['read:a'], 'the first tab is playing');
  audio.pause();
  await tick(40_000);
  assert.deepEqual(c2, ['read:a']);
  assert.ok(isHidden(second), 'it gives up');
});

test('Autoplay in a hidden page goes straight on when the undrawn message is only a part of the next reply', async (t) => {
  const app = await loadTimed();
  t.after(app.close);
  const clicks = [];
  await endedWhileHidden(app, clicks, {
    before: ({ box, place }) => {
      box.append(userPrompt(app));
      place(addReplyWithId(app, 'b-thinking', { withButton: false }), 900);
      place(addReplyWithId(app, 'b', { clicks }), 1000);
    },
  });
  await tick(1500);
  assert.deepEqual(clicks, ['read:a', 'read:b']);
});
