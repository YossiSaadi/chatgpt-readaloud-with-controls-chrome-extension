// Real-Chrome playback lane: the built interceptor and player, in headless
// Google Chrome, against a local fake of ChatGPT's read-aloud request.
//
// Why: the unit tests run on fakes whose play() always resolves and whose
// MediaSource never stalls or fails late (RT-107). Only a real browser shows
// whether a clip really plays to its end, what happens when the download
// breaks or stalls, and whether the play button still works when the browser
// refused to start the audio by itself.
//
// How: each scenario gets its own local server, its own Chrome (throwaway
// profile) and one page. The page is a tiny stand-in for ChatGPT: two replies,
// each with a "Read aloud" button that sends the synthesize request and plays
// whatever comes back, as ChatGPT does. The server decides how that request
// goes (whole, dropped, stalled, 429, empty). The script drives the page over
// the DevTools protocol with real mouse input and reads the player's state
// from the DOM. It asserts on states and ranges, never on exact milliseconds.
//
// It never touches chatgpt.com, sends nothing anywhere but 127.0.0.1, and only
// ever stops the Chrome processes it launched (by PID).
//
//   pnpm build && node scripts/playback-lane.mjs            (or: pnpm lane:playback)
//   node scripts/playback-lane.mjs --only drop,stall        run some scenarios
//   node scripts/playback-lane.mjs --list                   list them
//
// Environment:
//   CHROME_PATH              the Chrome to use (default: CHROME_BIN, then Google Chrome where it is usually installed)
//   PLAYBACK_LANE_DIST       the build to test (default: dist/). Used for mutation checks.
//   PLAYBACK_LANE_JOBS       scenarios run at once (default 3)
//   PLAYBACK_LANE_SLOW       multiplies every wait limit (default 1, or 2 when CI is set)
//   PLAYBACK_LANE_NO_SANDBOX=1   start Chrome with --no-sandbox (only for a machine where Chrome's sandbox cannot start)
//
// No dependency: node:http for the server, Node's built-in WebSocket (Node 22)
// for the DevTools protocol.

import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIST = process.env.PLAYBACK_LANE_DIST || join(ROOT, 'dist');
const FIXTURE = join(ROOT, 'scripts', 'lane-fixtures', 'tone24.aac');
const JOBS = Math.max(1, Number(process.env.PLAYBACK_LANE_JOBS) || 3);
const SLOW = Number(process.env.PLAYBACK_LANE_SLOW) || (process.env.CI ? 2 : 1);
const AUDIO_ID = 'chatgpt-read-aloud-controls-audio';
const PLAYER_ID = 'custom-chatgpt-audio-player';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- The clip ----
// The committed fixture is ~6 s of AAC-LC in ADTS frames at 24 kHz, the format
// ChatGPT's read-aloud returns. Longer clips repeat its frames in memory.
const FRAME_SECONDS = 1024 / 24000;

function adtsFrames(bytes) {
  const frames = [];
  let at = 0;
  while (at + 7 <= bytes.length && bytes[at] === 0xff && (bytes[at + 1] & 0xf6) === 0xf0) {
    const length = ((bytes[at + 3] & 0x03) << 11) | (bytes[at + 4] << 3) | (bytes[at + 5] >> 5);
    if (length < 7 || at + length > bytes.length) break;
    frames.push(bytes.subarray(at, at + length));
    at += length;
  }
  return frames;
}

let fixtureFrames = null;
// `seconds` of audio, cut on a frame boundary. from: skip this many seconds
// first, so a clip can be sent in parts that join exactly.
function clip(seconds, from = 0) {
  const first = Math.round(from / FRAME_SECONDS);
  const count = Math.round(seconds / FRAME_SECONDS);
  const parts = [];
  for (let i = first; i < first + count; i++) parts.push(fixtureFrames[i % fixtureFrames.length]);
  return Buffer.concat(parts);
}

// A long reply at about ChatGPT's bitrate: `count` frames, each padded to 500
// bytes (a decoder ignores what follows the audio inside a frame). Chrome's
// SourceBuffer holds about 10.5 MB, so 20 minutes (14 MB) do not fit in it.
function longClip(count) {
  const padded = fixtureFrames.map((frame) => {
    const bytes = Buffer.alloc(500);
    frame.copy(bytes);
    bytes[3] = (bytes[3] & 0xfc) | (500 >> 11);
    bytes[4] = (500 >> 3) & 0xff;
    bytes[5] = (bytes[5] & 0x1f) | ((500 & 7) << 5);
    return bytes;
  });
  return Buffer.concat(Array.from({ length: count }, (_, i) => padded[i % padded.length]));
}
// About 20 minutes, and a length whose last instant falls on frame `count`,
// one past the last: where the End key once hung (RT-128)
const LONG_FRAMES = (() => {
  let count = Math.ceil(1200 / FRAME_SECONDS / 3) * 3; // (a multiple of 3 is a whole number of microseconds)
  while (Math.floor((count * 1024) / 24000 / FRAME_SECONDS) !== count) count += 3;
  return count;
})();
const LONG_SECONDS = LONG_FRAMES * FRAME_SECONDS;

// ---- The served scripts ----
// The player only starts on chatgpt.com. The served copy (never the build
// itself) gets that one comparison pointed at 127.0.0.1. If the build stops
// matching, fail loudly: a player that silently never starts would make every
// scenario fail for the wrong reason.
const HOSTNAME_CHECK = /window\.location\.hostname\s*===?\s*(["'`])chatgpt\.com\1/g;

function servedScripts() {
  for (const name of ['interceptor.js', 'index.js']) {
    if (!existsSync(join(DIST, name))) throw new Error(`${join(DIST, name)} is missing: run \`pnpm build\` first`);
  }
  const index = readFileSync(join(DIST, 'index.js'), 'utf8');
  const matches = index.match(HOSTNAME_CHECK) ?? [];
  if (matches.length !== 1) {
    throw new Error(
      `the hostname patch no longer fits the build: expected exactly one \`window.location.hostname === "chatgpt.com"\` ` +
        `in ${join(DIST, 'index.js')}, found ${matches.length}. Update HOSTNAME_CHECK in scripts/playback-lane.mjs ` +
        `to match how src/index.ts now decides it is on ChatGPT.`,
    );
  }
  return {
    '/index.js': index.replace(HOSTNAME_CHECK, 'window.location.hostname==="127.0.0.1"'),
    '/interceptor.js': readFileSync(join(DIST, 'interceptor.js'), 'utf8'),
  };
}

// ---- The page: a stand-in for ChatGPT ----
// chrome.* is stubbed (the scripts run as plain page scripts here). The
// shortcut listener the player registers is kept, so a scenario can deliver a
// command exactly as the service worker would.
// late: the player script is left out, as on a page that is usable before
// the browser runs the extension's document_idle script; the scenario adds it
// with window.__loadPlayer() (RT-118).
const page = ({ late = false } = {}) => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>playback lane</title></head><body>
<main>
  <article><div data-message-id="m1"><p>The first reply. It has a few sentences. This is the last one.</p></div>
    <div><button id="read-m1" aria-label="Read aloud">Read aloud</button></div></article>
  <article><div data-message-id="m2"><p>The second reply. It also has a few sentences. This is its last one.</p></div>
    <div><button id="read-m2" aria-label="Read aloud">Read aloud</button></div></article>
</main>
<script>
const lane = { warnings: [], errors: [], events: [], elements: [], maxPlaying: 0, maxPos: {}, minPlayed: {}, copied: [], places: [], shortcutListeners: [], t0: performance.now() };
window.__lane = lane;
window.chrome = window.chrome || {};
chrome.runtime = {
  id: 'playback-lane',
  getManifest: () => ({ version: 'lane' }),
  sendMessage: () => Promise.resolve({}),
  onMessage: { addListener: (fn) => lane.shortcutListeners.push(fn) },
};
chrome.i18n = { getMessage: () => '' }; // the player falls back to its English text
const warn0 = console.warn.bind(console), error0 = console.error.bind(console);
console.warn = (...a) => { lane.warnings.push(a.map(String).join(' ')); warn0(...a); };
console.error = (...a) => { lane.errors.push(a.map(String).join(' ')); error0(...a); };
addEventListener('error', (e) => lane.errors.push('uncaught: ' + e.message));
addEventListener('unhandledrejection', (e) => lane.errors.push('unhandled rejection: ' + String(e.reason)));

// Every element the extension plays through, and what happened on it. Media
// events do not bubble, but they can be captured at the document.
const ours = (el) => el && el.id === '${AUDIO_ID}';
for (const type of ['play', 'playing', 'pause', 'waiting', 'ended', 'timeupdate', 'seeked']) {
  document.addEventListener(type, (e) => {
    const el = e.target;
    if (!ours(el)) return;
    if (!lane.elements.includes(el)) lane.elements.push(el);
    const rid = el.dataset.requestId;
    lane.maxPos[rid] = Math.max(lane.maxPos[rid] || 0, el.currentTime);
    // The earliest position at which sound really came out: playing, with
    // audio there, and not in the middle of a seek
    if ((type === 'timeupdate' || type === 'playing') && !el.paused && !el.seeking && el.readyState >= 3) {
      lane.minPlayed[rid] = Math.min(lane.minPlayed[rid] ?? Infinity, el.currentTime);
    }
    if (type !== 'timeupdate') {
      lane.events.push({
        at: +((performance.now() - lane.t0) / 1000).toFixed(2), type, rid, pos: +el.currentTime.toFixed(2),
        volume: el.volume, muted: el.muted, rate: el.playbackRate,
      });
    }
    lane.maxPlaying = Math.max(lane.maxPlaying, lane.elements.filter((x) => !x.paused && !x.ended).length);
  }, true);
}

// ChatGPT's side: send the request, then play what comes back (the extension
// answers with a short silent clip). A reply already fetched is played again
// from memory, with no request, which is what ChatGPT does.
const gpt = { calls: 0, settled: [], held: {}, clicks: { m1: 0, m2: 0 } };
window.__gpt = gpt;
gpt.read = (id) => {
  if (gpt.held[id]) {
    gpt.held[id].currentTime = 0;
    gpt.held[id].play().catch(() => {});
    return;
  }
  const n = gpt.calls++;
  gpt.settled[n] = 'pending';
  fetch('/backend-api/synthesize?message_id=' + id + '&format=aac').then(async (r) => {
    gpt.settled[n] = 'resolved ' + r.status;
    if (!r.ok) return;
    const audio = new Audio(URL.createObjectURL(await r.blob()));
    gpt.held[id] = audio;
    audio.play().catch(() => {});
  }, (e) => { gpt.settled[n] = 'rejected ' + e.name; });
};
for (const id of ['m1', 'm2']) {
  document.getElementById('read-' + id).addEventListener('click', () => { gpt.clicks[id]++; gpt.read(id); });
}

// What the player tells the interceptor about the place to resume at
window.addEventListener('message', (e) => {
  const d = e.data;
  if (d && d.source === 'chatgpt-read-aloud-controls' && d.type === 'RESUME_PLACE') lane.places.push(d.time === undefined ? null : d.time);
});

// What "Copy details" puts on the clipboard, whichever way it gets there
if (navigator.clipboard) {
  const writeText = navigator.clipboard.writeText.bind(navigator.clipboard);
  navigator.clipboard.writeText = (text) => writeText(text).then(
    () => { lane.copied.push({ via: 'clipboard', text }); },
    (e) => { lane.copied.push({ via: 'clipboard refused: ' + e.name }); throw e; },
  );
}
document.addEventListener('copy', () => lane.copied.push({ via: 'selection', text: document.activeElement && document.activeElement.value }));

// A timer that says how often this page's timers really fire (a hidden page is throttled)
lane.ticks = 0;
setInterval(() => { lane.ticks++; }, 50);

window.__snap = () => {
  const a = document.getElementById('${AUDIO_ID}');
  const u = document.getElementById('${PLAYER_ID}');
  // Rendered: neither it nor anything around it is display:none or hidden
  const shown = (el) => !!el && el.checkVisibility({ visibilityProperty: true });
  const text = (q) => { const el = u && u.querySelector(q); return shown(el) ? el.textContent.trim() : ''; };
  const play = u && u.querySelector('.play-pause-button');
  return {
    at: +((performance.now() - lane.t0) / 1000).toFixed(2),
    visibility: document.visibilityState,
    activated: navigator.userActivation ? navigator.userActivation.hasBeenActive : null,
    audio: a ? {
      rid: a.dataset.requestId,
      pos: +a.currentTime.toFixed(3),
      paused: a.paused,
      ended: a.ended,
      end: a.buffered.length ? +a.buffered.end(a.buffered.length - 1).toFixed(3) : 0,
      duration: Number.isFinite(a.duration) ? +a.duration.toFixed(3) : null,
      streaming: a.dataset.streaming === 'true',
    } : null,
    audioElements: document.querySelectorAll('audio[id="${AUDIO_ID}"]').length,
    tracked: lane.elements.map((x) => ({ rid: x.dataset.requestId, paused: x.paused, onPage: x.isConnected })),
    playingNow: lane.elements.filter((x) => !x.paused && !x.ended).length,
    maxPlaying: lane.maxPlaying,
    maxPos: lane.maxPos,
    minPlayed: lane.minPlayed,
    copied: lane.copied,
    places: lane.places,
    ui: u ? {
      open: u.classList.contains('visible') && !u.classList.contains('hidden'),
      disabled: u.classList.contains('disabled'),
      notice: u.classList.contains('ra-notice') ? text('.tip') : '',
      error: text('.error-message .error-text'),
      retry: shown(u.querySelector('.error-message .retry-button')),
      copy: text('.error-message .copy-details'),
      total: text('.total-time'),
      download: shown(u.querySelector('.download-button')),
      status: (u.querySelector('#chatgpt-ra-playback-status') || {}).textContent || '',
      playLabel: play ? play.getAttribute('aria-label') : '',
    } : null,
    gpt: { calls: gpt.calls, settled: gpt.settled, clicks: gpt.clicks },
    ticks: lane.ticks,
    events: lane.events,
    warnings: lane.warnings,
    errors: lane.errors,
  };
};

// A keyboard shortcut, as src/background.ts delivers it
window.__shortcut = (command) => {
  let handled = false;
  for (const fn of lane.shortcutListeners) fn({ command, deadline: Date.now() + 10000 }, {}, (v) => { handled = v === true; });
  return handled;
};
window.__loadPlayer = () => new Promise((resolve, reject) => {
  const script = document.createElement('script');
  script.src = '/index.js';
  script.onload = () => resolve(true);
  script.onerror = () => reject(new Error('index.js did not load'));
  document.body.append(script);
});
</script>
<script src="/interceptor.js"></script>
${late ? '' : '<script src="/index.js"></script>'}
</body></html>`;

// ---- Chrome ----

function findChrome() {
  if (process.env.CHROME_PATH) {
    if (!existsSync(process.env.CHROME_PATH)) throw new Error(`CHROME_PATH does not exist: ${process.env.CHROME_PATH}`);
    return process.env.CHROME_PATH;
  }
  const candidates = [
    process.env.CHROME_BIN, // set on GitHub's runners
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/opt/google/chrome/chrome',
    process.env.PROGRAMFILES && join(process.env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ];
  // Then google-chrome on the PATH (how GitHub's Ubuntu runners install it)
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    for (const name of ['google-chrome', 'google-chrome-stable']) candidates.push(join(dir, name));
  }
  const found = candidates.find((c) => c && existsSync(c));
  if (!found) {
    throw new Error(
      'Google Chrome not found. Install it, or set CHROME_PATH. It must be Google Chrome (or another build with AAC): ' +
        'plain Chromium cannot play the AAC that ChatGPT sends.',
    );
  }
  return found;
}

// A minimal DevTools-protocol client over one WebSocket (flat sessions)
class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      if (message.error) waiter.reject(new Error(`${waiter.method}: ${message.error.message}`));
      else waiter.resolve(message.result);
    });
    ws.addEventListener('close', () => {
      for (const waiter of this.pending.values()) waiter.reject(new Error(`${waiter.method}: Chrome closed the connection`));
      this.pending.clear();
    });
  }

  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new Error('could not connect to Chrome DevTools')), { once: true });
    });
    return new Cdp(ws);
  }

  send(method, params = {}, sessionId = undefined) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // already closed
    }
  }
}

// Chrome keeps its sandbox. Only in CI, and only when Chrome itself says its
// sandbox cannot start there, is it started again without one, and the output
// says so. (GitHub's Ubuntu image lets Google Chrome keep its sandbox.)
let noSandbox = process.env.PLAYBACK_LANE_NO_SANDBOX === '1';
let warnedNoSandbox = false;

// Start one Chrome on a throwaway profile and attach to its first page.
// allowAutoplay false leaves Chrome's own autoplay policy in force.
async function launchChrome(chromePath, { allowAutoplay }) {
  const sandboxModes = noSandbox ? [false] : process.env.CI ? [true, false] : [true];
  let lastError = null;
  for (const sandbox of sandboxModes) {
    const profile = mkdtempSync(join(tmpdir(), 'ra-playback-lane-'));
    const args = [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--window-size=1280,800',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      // No sound, and no need for a sound card: Chrome plays into a null
      // output that still runs on the clock, so currentTime advances on a
      // machine with no audio device (a CI runner).
      '--mute-audio',
      '--disable-audio-output',
      // The scenarios take seconds; nothing here should wait on the network
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
    ];
    if (allowAutoplay) args.push('--autoplay-policy=no-user-gesture-required');
    if (!sandbox) args.push('--no-sandbox');
    args.push('about:blank');
    const child = spawn(chromePath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 8000) stderr += chunk;
    });
    let exited = false;
    child.on('exit', () => (exited = true));
    const stop = async () => {
      if (!exited) {
        try {
          process.kill(child.pid); // only the Chrome this script started
        } catch {
          // already gone
        }
      }
      for (let i = 0; i < 20 && !exited; i++) await sleep(100);
      try {
        rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      } catch {
        // a leftover temp profile is harmless
      }
    };
    try {
      // Chrome writes the port it chose into the profile
      const portFile = join(profile, 'DevToolsActivePort');
      const deadline = Date.now() + 20000 * SLOW;
      while (!existsSync(portFile) || readFileSync(portFile, 'utf8').split('\n').length < 2) {
        if (exited) throw new Error(`Chrome exited before it was ready. Its output:\n${stderr.trim() || '(none)'}`);
        if (Date.now() > deadline) throw new Error(`Chrome did not open its DevTools port in time. Its output:\n${stderr.trim() || '(none)'}`);
        await sleep(50);
      }
      const [port, path] = readFileSync(portFile, 'utf8').trim().split('\n');
      const cdp = await Cdp.connect(`ws://127.0.0.1:${port}${path}`);
      const { targetInfos } = await cdp.send('Target.getTargets');
      const target = targetInfos.find((t) => t.type === 'page');
      if (!target) throw new Error('Chrome started without a page');
      const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
      if (!sandbox && !warnedNoSandbox) {
        warnedNoSandbox = true;
        console.log(
          process.env.PLAYBACK_LANE_NO_SANDBOX === '1'
            ? 'NOTE  Chrome runs with --no-sandbox (PLAYBACK_LANE_NO_SANDBOX=1).'
            : 'NOTE  Chrome did not start with its sandbox on this machine, so it runs with --no-sandbox. ' +
                'It only ever loads this script\'s own page from 127.0.0.1.',
        );
      }
      return { cdp, sessionId, targetId: target.targetId, stop, pid: child.pid };
    } catch (error) {
      lastError = error;
      await stop();
      if (!/sandbox|namespace/i.test(String(error?.message))) break; // not a sandbox problem: no second try
      noSandbox = true;
    }
  }
  throw lastError;
}

// ---- One scenario's page, server and assertions ----

class Failure extends Error {}

class Run {
  constructor() {
    this.chrome = null; // set once Chrome is up
    this.requests = 0; // synthesize requests that reached the server
    this.responses = []; // their response objects, in order
    this.serve = null; // (res, n) => void, set by the scenario
    this.notes = [];
    this.last = null; // the last snapshot, printed when a wait or check fails
  }

  cdp(method, params) {
    return this.chrome.cdp.send(method, params, this.chrome.sessionId);
  }

  // Run an expression in the page and return its value
  async script(expression) {
    const result = await this.cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) {
      throw new Error(`page script failed: ${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`);
    }
    return result.result.value;
  }

  async snap() {
    // (null until the page's own script has run)
    const s = await this.script('window.__snap ? window.__snap() : null');
    if (s) this.last = { ...s, requests: this.requests };
    return s ? this.last : null;
  }

  note(text) {
    this.notes.push(text);
  }

  check(ok, what) {
    if (!ok) throw new Failure(what);
  }

  // Poll the page until `test(snapshot)` holds. The limit is generous (and
  // scaled on slow machines): it only bounds a failure, a pass returns at once.
  async until(what, test, seconds = 10) {
    const deadline = Date.now() + seconds * 1000 * SLOW;
    for (;;) {
      const s = await this.snap();
      if (s && test(s)) return s;
      if (Date.now() > deadline) throw new Failure(`waited ${seconds * SLOW} s for: ${what}`);
      await sleep(75);
    }
  }

  // Watch for `seconds` and fail if `test(snapshot)` ever holds. For proving
  // that something does not happen (a second request, sound after Close).
  async never(what, test, seconds = 1) {
    const deadline = Date.now() + seconds * 1000;
    for (;;) {
      const s = await this.snap();
      if (test(s)) throw new Failure(`must not happen: ${what}`);
      if (Date.now() > deadline) return s;
      await sleep(75);
    }
  }

  // A real mouse click, through Chrome's input pipeline, at the centre of the
  // element. The player folds to a small pill when left alone and grows under
  // the pointer, so the pointer is first moved onto it, as a person would.
  async click(selector) {
    const locate = `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return { missing: true };
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      const hit = r.width > 0 && r.height > 0 ? document.elementFromPoint(x, y) : null;
      const owner = document.getElementById('${PLAYER_ID}');
      const o = owner && owner.contains(el) ? owner.getBoundingClientRect() : null;
      return { x, y, ok: !!hit && (hit === el || el.contains(hit)), owner: o && { x: o.left + o.width / 2, y: o.top + o.height / 2 } };
    })()`;
    const deadline = Date.now() + 5000 * SLOW;
    for (;;) {
      const at = await this.script(locate);
      if (at.ok) {
        const point = { x: at.x, y: at.y, button: 'left', clickCount: 1 };
        await this.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y });
        await this.cdp('Input.dispatchMouseEvent', { type: 'mousePressed', ...point });
        await this.cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point });
        return;
      }
      if (Date.now() > deadline) {
        throw new Failure(`could not click ${selector}: ${at.missing ? 'it is not on the page' : 'it is hidden or covered'}`);
      }
      if (at.owner) await this.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.owner.x, y: at.owner.y });
      await sleep(100);
    }
  }
}

// A key pressed on the player's progress bar
const barKey = async (t, key) => {
  await t.script(`document.querySelector('#${PLAYER_ID} .progress-bar').focus(); true`);
  for (const type of ['keyDown', 'keyUp']) await t.cdp('Input.dispatchKeyEvent', { type, key, code: key });
};

// What every scenario may not do, whatever else it checks
function commonChecks(t, s, { allowWarnings = [] } = {}) {
  t.check(s.maxPlaying <= 1, `two of the extension's audio elements played at once (${s.maxPlaying})`);
  t.check(s.audioElements <= 1, `${s.audioElements} audio elements with the extension's id are on the page`);
  t.check(s.errors.length === 0, `the page logged errors: ${JSON.stringify(s.errors)}`);
  const unexpected = s.warnings.filter((w) => !allowWarnings.some((allowed) => allowed.test(w)));
  t.check(unexpected.length === 0, `unexpected console warnings: ${JSON.stringify(unexpected)}`);
}

const playing = (s) => !!s.audio && !s.audio.paused;
const closed = (s) => !s.audio && !!s.ui && !s.ui.open;
const whole = (res, bytes) => {
  res.writeHead(200, { 'content-type': 'audio/aac', 'content-length': String(bytes.length) });
  res.end(bytes);
};
// The console line the interceptor prints for a failed read-aloud (RT-100)
const FAILED_LINE = /read-aloud failed/;

// The first read-aloud of reply 1: `seconds` arrive, the connection breaks,
// what arrived plays out, and the error is on show with Try again
async function dropAt(t, seconds) {
  await t.click('#read-m1');
  await t.until(`about ${seconds} s to arrive`, (x) => playing(x) && x.audio.end > seconds - 0.5);
  t.responses[0].destroy();
  return t.until('the error to show once the audio ran out', (x) => !x.audio && !!x.ui.error && x.ui.retry, seconds + 12);
}
// The player's saved settings, as it stores them (before anything plays)
const savedSettings = (t, settings) =>
  t.script(`localStorage.setItem('chatgpt-read-aloud-controls:prefs', ${JSON.stringify(JSON.stringify(settings))}); true`);

// Like ChatGPT (seen live 2026-12-28): turns far from the view leave the page,
// their place stays, and the buttons under a reply are drawn only when that
// spot is near the view. turns: [id, height, 'none' (never has a Read aloud button) or 'always' (drawn
// wherever it is, as ChatGPT does for the last reply)].
const virtualPage = (turns) => `{
  document.querySelector('main').remove();
  const box = document.createElement('div');
  box.id = 'box';
  box.style.cssText = 'position:fixed;inset:0;overflow-y:auto';
  const turns = ${JSON.stringify(turns)}.map(([id, height, without]) => {
    const turn = document.createElement('section');
    turn.style.cssText = 'height:' + (height + 200) + 'px;overflow:hidden';
    window.__gpt.clicks[id] = 0;
    box.append(turn);
    return { id, height, turn, without };
  });
  document.body.prepend(box);
  const draw = () => {
    const view = box.clientHeight;
    for (const { id, height, turn, without } of turns) {
      const r = turn.getBoundingClientRect();
      const near = r.bottom > -300 && r.top < view + 300;
      if (!near) { turn.replaceChildren(); continue; }
      if (!turn.firstChild) {
        turn.innerHTML = '<div data-user-message-bubble="true" style="height:100px">A question.</div><div><div data-chatgpt-selection-message-id="' + id + '" style="height:' + height + 'px"><p>The answer ' + id + '.</p></div><div class="bar" style="height:40px"></div></div>';
      }
      const bar = turn.querySelector('.bar');
      const at = bar.getBoundingClientRect();
      const drawn = without === 'always' || (at.bottom > -50 && at.top < view + 50);
      if (drawn && without !== 'none' && !bar.firstChild) {
        const button = document.createElement('button');
        button.id = 'read-' + id;
        button.setAttribute('aria-label', 'Read aloud');
        button.textContent = 'Read aloud';
        button.addEventListener('click', () => { window.__gpt.clicks[id]++; window.__gpt.read(id); });
        bar.append(button);
      } else if (!drawn) bar.replaceChildren();
    }
  };
  box.addEventListener('scroll', () => setTimeout(draw, 150));
  draw();
  window.__toTop = () => { box.scrollTop = 0; };
  box.scrollTop = 5700;
} true`;

const scenarios = [
  {
    name: 'normal',
    title: 'a normal clip plays to its end and closes',
    async run(t) {
      t.serve = (res) => whole(res, clip(4));
      await t.click('#read-m1');
      let s = await t.until('the clip to start playing', (x) => playing(x) && x.audio.pos > 0.3);
      t.check(s.ui.open && !s.ui.disabled && !s.ui.error, 'the player is open, enabled and shows no error while playing');
      s = await t.until('the download to finish and the length to be known', (x) => !!x.audio && x.audio.duration !== null);
      t.check(Math.abs(s.audio.duration - 4) < 0.3, `the clip is about 4 s long (got ${s.audio.duration})`);
      const rid = s.audio.rid;
      s = await t.until('the clip to end and the player to close', closed, 16);
      t.check(s.events.some((e) => e.type === 'ended' && e.rid === rid), 'the audio element fired "ended"');
      t.check(s.maxPos[rid] >= 3.6, `it played to its end (reached ${s.maxPos[rid]} s of 4)`);
      t.check(t.requests === 1, `exactly one request was sent (${t.requests})`);
      t.check(s.gpt.settled[0] === 'resolved 200', `ChatGPT got a normal answer (${s.gpt.settled[0]})`);
      commonChecks(t, s);
    },
  },
  {
    name: 'drop',
    title: 'a dropped download plays out what arrived, then shows the error, with one request',
    async run(t) {
      // 4 s arrive, then the connection breaks (chunked, so it is a network error, not a short clip)
      t.serve = (res) => {
        res.writeHead(200, { 'content-type': 'audio/aac' });
        res.write(clip(4));
      };
      await t.click('#read-m1');
      let s = await t.until('playback to start with about 4 s buffered', (x) => playing(x) && x.audio.pos > 0.4 && x.audio.end > 3.5);
      const rid = s.audio.rid;
      t.check(s.audio.pos < 3, `the connection is cut while audio is still ahead (at ${s.audio.pos} s)`);
      t.responses[0].destroy();
      s = await t.until('ChatGPT to be told the request failed', (x) => /^rejected/.test(x.gpt.settled[0]));
      // The audio that arrived must go on playing: no error yet, element kept
      s = await t.until('playback to go on after the drop', (x) => !x.audio || x.ui.error || x.audio.pos > s.audio.pos + 0.3);
      t.check(!!s.audio && !s.ui.error, `after the drop the buffered audio keeps playing with no error yet (error: "${s.ui.error}", element: ${!!s.audio})`);
      // No more is coming: the total is what arrived, and no download is promised
      t.check(/^0:0[34]$/.test(s.ui.total), `the total time is the audio that arrived (got "${s.ui.total}")`);
      t.check(!s.ui.download, 'the Download button is not offered for a clip that broke off');
      s = await t.until('the error to show once the audio ran out', (x) => !!x.ui.error, 12);
      t.check(/rest of the audio/.test(s.ui.error), `the error says the rest did not load (got "${s.ui.error}")`);
      t.check(s.maxPos[rid] >= 3.5, `what arrived was played out first (reached ${s.maxPos[rid]} s of 4)`);
      t.check(!s.events.some((e) => e.type === 'ended'), 'a cut-short clip never fires "ended" (Autoplay would move on)');
      s = await t.until('the element to be removed after the error', (x) => !x.audio, 3);
      s = await t.never('a second request', () => t.requests > 1, 1.5);
      t.check(t.requests === 1, `exactly one request was sent (${t.requests})`);
      t.check(s.ui.open && !!s.ui.error, 'the error stays on screen');
      commonChecks(t, s, { allowWarnings: [FAILED_LINE] });
    },
  },
  {
    name: 'stall',
    title: 'a stall shows Buffering, then playback resumes when audio arrives',
    async run(t) {
      t.serve = (res) => {
        res.writeHead(200, { 'content-type': 'audio/aac' });
        res.write(clip(2));
      };
      await t.click('#read-m1');
      let s = await t.until('playback to start', (x) => playing(x) && x.audio.pos > 0.3);
      t.check(!s.ui.notice, `no status while audio is ahead (got "${s.ui.notice}")`);
      s = await t.until('"Buffering…" once the 2 s ran out', (x) => /Buffering/.test(x.ui?.notice ?? ''), 12);
      t.check(s.audio && !s.audio.paused, 'the element is waiting, not paused');
      t.check(s.audio.pos > 1.5 && s.audio.pos < 2.2, `it stalled where the audio ran out (at ${s.audio.pos} s of 2)`);
      t.check(!s.ui.error, `Buffering is a status, not an error (got "${s.ui.error}")`);
      const stalledAt = s.audio.pos;
      const rid = s.audio.rid;
      t.responses[0].end(clip(2, 2)); // the rest arrives
      s = await t.until('playback to resume and the status to clear', (x) => !!x.audio && x.audio.pos > stalledAt + 0.3 && !x.ui.notice);
      s = await t.until('the clip to end and the player to close', closed, 16);
      t.check(s.maxPos[rid] >= 3.6, `it played to its end after resuming (reached ${s.maxPos[rid]} s of 4)`);
      t.check(s.events.some((e) => e.type === 'waiting' && e.pos > 1.5), 'the element reported "waiting" at the stall');
      t.check(t.requests === 1, `exactly one request was sent (${t.requests})`);
      t.check(s.gpt.settled[0] === 'resolved 200', `ChatGPT got a normal answer (${s.gpt.settled[0]})`);
      commonChecks(t, s);
    },
  },
  {
    name: 'stall-forever',
    title: 'a stall that never recovers says the audio stopped arriving, and sends nothing',
    async run(t) {
      t.serve = (res) => {
        res.writeHead(200, { 'content-type': 'audio/aac' });
        res.write(clip(2)); // and then nothing, with the connection left open
      };
      await t.click('#read-m1');
      let s = await t.until('"Buffering…" once the 2 s ran out', (x) => /Buffering/.test(x.ui?.notice ?? ''), 14);
      const bufferingAt = Date.now();
      // The player waits 20 s with nothing arriving before it says so
      s = await t.until('"The audio stopped arriving"', (x) => /stopped arriving/.test(x.ui?.notice ?? ''), 32);
      const waited = (Date.now() - bufferingAt) / 1000;
      t.check(waited > 12, `it does not give up on a short stall (said so after ${waited.toFixed(1)} s of Buffering)`);
      t.check(!!s.audio && !s.ui.error, 'the element is kept and no error replaces the status');
      t.check(s.gpt.settled[0] === 'pending', `ChatGPT's request is left alone (${s.gpt.settled[0]})`);
      t.check(t.requests === 1, `exactly one request was sent (${t.requests})`);
      // Close still works, and nothing is sent afterwards
      await t.click(`#${PLAYER_ID} .close-button`);
      s = await t.until('Close to remove the audio and hide the player', closed, 5);
      s = await t.never('a request after Close', () => t.requests > 1, 1);
      commonChecks(t, s, { allowWarnings: [/the audio stopped arriving/] });
    },
  },
  {
    name: 'http-429',
    title: 'a 429 shows the rate-limit message, with one request',
    async run(t) {
      t.serve = (res) => {
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end('{"detail":"rate limited"}');
      };
      await t.click('#read-m1');
      let s = await t.until('the error to show', (x) => !!x.ui?.error);
      t.check(/limiting requests/.test(s.ui.error), `the error names the rate limit (got "${s.ui.error}")`);
      t.check(!/rate limited/.test(s.ui.error), 'no text from the response reaches the player');
      t.check(!s.audio, 'there is no audio element');
      s = await t.until('ChatGPT to get the 429 itself', (x) => x.gpt.settled[0] === 'resolved 429', 3);
      s = await t.never('a second request', () => t.requests > 1, 1.5);
      t.check(t.requests === 1, `exactly one request was sent (${t.requests})`);
      commonChecks(t, s, { allowWarnings: [FAILED_LINE] });
    },
  },
  {
    name: 'try-again',
    title: "Try again presses ChatGPT's own Read aloud once, which makes one new request",
    async run(t) {
      t.serve = (res, n) => {
        if (n === 0) {
          res.writeHead(429, { 'content-type': 'application/json' });
          res.end('{}');
        } else whole(res, clip(2));
      };
      await t.click('#read-m1');
      let s = await t.until('the error to show with a Try again button', (x) => !!x.ui?.error && x.ui.retry);
      s = await t.never('a request before Try again is pressed', () => t.requests > 1, 1);
      t.check(s.gpt.clicks.m1 === 1, `Read aloud has been pressed once so far (${s.gpt.clicks.m1})`);
      await t.click(`#${PLAYER_ID} .error-message .retry-button`);
      s = await t.until('the clip to play after Try again', (x) => playing(x) && x.audio.pos > 0.3 && !x.ui.error);
      const rid = s.audio.rid;
      t.check(s.gpt.clicks.m1 === 2, `Try again pressed the page's own Read aloud exactly once (${s.gpt.clicks.m1 - 1} presses)`);
      t.check(s.gpt.clicks.m2 === 0, 'the other reply was not touched');
      s = await t.until('the clip to end and the player to close', closed, 14);
      t.check(s.gpt.clicks.m1 === 2 && s.gpt.calls === 2, `nothing was pressed again (${s.gpt.clicks.m1 - 1} presses, ${s.gpt.calls} requests by the page)`);
      t.check(t.requests === 2, `exactly one new request reached the server (${t.requests} in total)`);
      t.check(s.maxPos[rid] >= 1.6, `the new clip played to its end (reached ${s.maxPos[rid]} s of 2)`);
      commonChecks(t, s, { allowWarnings: [FAILED_LINE] });
    },
  },
  {
    name: 'empty-200',
    title: 'an empty 200 is a failure, is not kept, and the next click asks again',
    async run(t) {
      t.serve = (res, n) => {
        if (n === 0) {
          res.writeHead(200, { 'content-type': 'audio/aac' });
          res.end();
        } else whole(res, clip(2));
      };
      await t.click('#read-m1');
      let s = await t.until('the error to show', (x) => !!x.ui?.error);
      t.check(/Couldn't load the audio/.test(s.ui.error), `the general load error shows (got "${s.ui.error}")`);
      t.check(!s.audio, 'there is no audio element');
      s = await t.until('ChatGPT to be told the request failed', (x) => /^rejected/.test(x.gpt.settled[0]), 3);
      s = await t.never('a second request by itself', () => t.requests > 1, 1.5);
      // Not cached as a silent clip: a new click (ChatGPT's own new request) plays
      await t.click('#read-m1');
      s = await t.until('the second click to play the real clip', (x) => playing(x) && x.audio.pos > 0.3 && !x.ui.error);
      t.check(t.requests === 2, `the second click sent ChatGPT's own new request, and only that (${t.requests})`);
      commonChecks(t, s, { allowWarnings: [FAILED_LINE] });
    },
  },
  {
    name: 'replay',
    title: 'a second click replays from memory with no second request',
    async run(t) {
      t.serve = (res) => whole(res, clip(2));
      await t.click('#read-m1');
      let s = await t.until('the clip to start playing', (x) => playing(x) && x.audio.pos > 0.3);
      const first = s.audio.rid;
      s = await t.until('the clip to end and the player to close', closed, 14);
      t.check(t.requests === 1, `one request so far (${t.requests})`);
      await t.click('#read-m1'); // ChatGPT plays its copy from memory: no request
      s = await t.until('the replay to start playing', (x) => playing(x) && x.audio.pos > 0.3);
      t.check(s.audio.rid !== first, 'the replay is a new playback, not the old element');
      t.check(s.ui.open && !s.ui.error, 'the player is open with no error');
      const second = s.audio.rid;
      s = await t.until('the replay to end and the player to close', closed, 14);
      t.check(s.maxPos[second] >= 1.6, `the replay played to its end (reached ${s.maxPos[second]} s of 2)`);
      t.check(t.requests === 1, `the replay sent no request (${t.requests} in total)`);
      t.check(s.gpt.calls === 1, 'ChatGPT itself asked once');
      commonChecks(t, s);
    },
  },
  {
    name: 'close',
    title: 'Close while the clip is still downloading stops the sound and keeps the clip',
    async run(t) {
      t.serve = (res) => {
        res.writeHead(200, { 'content-type': 'audio/aac' });
        res.write(clip(3));
      };
      await t.click('#read-m1');
      let s = await t.until('playback to start', (x) => playing(x) && x.audio.pos > 0.4);
      t.check(s.audio.streaming, 'the clip is still downloading');
      await t.click(`#${PLAYER_ID} .close-button`);
      s = await t.until('Close to remove the audio and hide the player', closed, 5);
      t.check(s.playingNow === 0, 'nothing is playing after Close');
      t.responses[0].end(clip(3, 3)); // the rest arrives after the player closed
      s = await t.until('ChatGPT to still get its answer', (x) => x.gpt.settled[0] === 'resolved 200', 5);
      s = await t.never('sound or a player after Close', (x) => !!x.audio || x.ui.open || x.playingNow > 0, 1.2);
      // The finished download was kept: the next click replays it, with no request
      await t.click('#read-m1');
      s = await t.until('the kept clip to replay', (x) => playing(x) && x.audio.pos > 0.3 && !x.ui.error);
      t.check(t.requests === 1, `exactly one request was sent (${t.requests})`);
      commonChecks(t, s);
    },
  },
  {
    name: 'replace',
    title: 'a newer read-aloud replaces the older one with no overlap',
    async run(t) {
      t.serve = (res) => whole(res, clip(8));
      await t.click('#read-m1');
      let s = await t.until('the first clip to play', (x) => playing(x) && x.audio.pos > 0.6);
      const first = s.audio.rid;
      await t.click('#read-m2');
      s = await t.until('the second clip to play', (x) => playing(x) && x.audio.rid !== first && x.audio.pos > 0.4);
      t.check(s.playingNow === 1, `only the new clip is playing (${s.playingNow} elements playing)`);
      t.check(s.maxPlaying === 1, `the two clips never played at once (most at one time: ${s.maxPlaying})`);
      t.check(s.audioElements === 1, 'the old element is gone from the page');
      const old = s.tracked.find((x) => x.rid === first);
      t.check(old.paused && !old.onPage, `the old element is paused and off the page (${JSON.stringify(old)})`);
      t.check(s.ui.open && !s.ui.error, 'the player is open on the new clip');
      // Let them run on: the old clip must stay silent
      s = await t.never('the old clip sounding again', (x) => x.playingNow > 1, 1);
      t.check(t.requests === 2, `one request per read-aloud (${t.requests})`);
      commonChecks(t, s);
    },
  },
  {
    name: 'autoplay-blocked',
    title: 'when the browser blocks autoplay, the play button starts the clip',
    allowAutoplay: false,
    async run(t) {
      t.serve = (res) => whole(res, clip(3));
      // Started by script with no user gesture, as Autoplay of a new reply is,
      // so Chrome's own autoplay policy decides
      await t.script('window.__gpt.read("m1")');
      let s = await t.until('the clip to download and the player to be ready', (x) => !!x.audio && x.audio.duration !== null && !!x.ui?.open && !x.ui.disabled);
      await sleep(500); // give a play() that was going to work time to move the position
      s = await t.snap();
      if (!s.audio.paused || s.audio.pos > 0) {
        return { skip: `this Chrome started the audio without a user gesture (activated: ${s.activated}), so the blocked case cannot be shown here` };
      }
      t.check(s.activated === false, 'the page has had no user gesture');
      t.check(s.ui.playLabel === 'Play' && !s.ui.error, `the player shows Play and no error (label "${s.ui.playLabel}", error "${s.ui.error}")`);
      await t.click(`#${PLAYER_ID} .play-pause-button`);
      s = await t.until('the play button to start the clip', (x) => playing(x) && x.audio.pos > 0.3);
      s = await t.until('the button to turn into Pause', (x) => x.ui.playLabel === 'Pause', 3);
      const rid = s.audio.rid;
      s = await t.until('the clip to end and the player to close', closed, 14);
      t.check(s.maxPos[rid] >= 2.6, `it played to its end (reached ${s.maxPos[rid]} s of 3)`);
      t.check(t.requests === 1, `exactly one request was sent (${t.requests})`);
      commonChecks(t, s);
    },
  },
  {
    name: 'hidden-chat',
    title: 'Autoplay stops at the end of this chat, though another chat is kept hidden in the page',
    async run(t) {
      t.serve = (res) => whole(res, clip(3));
      await t.script(`localStorage.setItem('chatgpt-read-aloud-controls:prefs', ${JSON.stringify(JSON.stringify({ speed: 1, volume: 1, muted: false, continuous: true, followAlong: true }))});
        const other = document.createElement('main');
        other.style.display = 'none';
        other.innerHTML = '<article><div data-message-id="m3"><p>A reply in another chat.</p></div><div><button id="read-m3" aria-label="Read aloud">Read aloud</button></div></article>';
        document.querySelector('main').after(other);
        window.__gpt.clicks.m3 = 0;
        document.getElementById('read-m3').addEventListener('click', () => { window.__gpt.clicks.m3++; window.__gpt.read('m3'); });
        true`);
      await t.click('#read-m1');
      let s = await t.until('Autoplay to go on to reply 2', (x) => x.gpt.clicks.m2 === 1, 12);
      s = await t.until('reply 2 to end and the player to close', closed, 14);
      await sleep(1500);
      s = await t.snap();
      t.check(s.gpt.clicks.m3 === 0, `the hidden chat's reply was not started (${s.gpt.clicks.m3})`);
      t.check(t.requests === 2, `exactly two requests were sent (${t.requests})`);
      commonChecks(t, s);
    },
  },
  {
    name: 'skips',
    title: 'the ±10 s buttons land about 10 s away',
    async run(t) {
      t.serve = (res) => whole(res, clip(45));
      await t.click('#read-m1');
      let s = await t.until('the clip to play with its length known', (x) => playing(x) && x.audio.pos > 0.2 && x.audio.duration !== null);
      t.check(Math.abs(s.audio.duration - 45) < 0.5, `the clip is about 45 s long (got ${s.audio.duration})`);
      // A skip snaps to the nearest pause within 3 s of the target, and the
      // clip keeps playing while we look: allow for both.
      const skip = async (selector, from, delta) => {
        const seeks = s.events.filter((e) => e.type === 'seeked').length;
        await t.click(`#${PLAYER_ID} ${selector}`);
        s = await t.until(`${selector} to move the position`, (x) => x.events.filter((e) => e.type === 'seeked').length > seeks, 5);
        const moved = s.audio.pos - from;
        t.check(
          moved > delta - 3.2 && moved < delta + 3.2 + 1.5,
          `${selector} from ${from.toFixed(1)} s lands about ${delta} s away (landed at ${s.audio.pos.toFixed(1)} s)`,
        );
        return s.audio.pos;
      };
      let at = await skip('.skip-forward', s.audio.pos, 10);
      at = await skip('.skip-forward', at, 10);
      await skip('.skip-backward', at, -10);
      // A skip back near the start stops at the start
      await t.click(`#${PLAYER_ID} .skip-backward`);
      await t.click(`#${PLAYER_ID} .skip-backward`);
      s = await t.until('skipping back past the start to land at the start', (x) => !!x.audio && x.audio.pos < 3, 5);
      s = await t.until('playback to carry on after the skips', (x) => playing(x) && x.audio.pos > s.audio.pos + 0.3, 5);
      t.check(t.requests === 1, `exactly one request was sent (${t.requests})`);
      commonChecks(t, s);
    },
  },
  {
    name: 'reply-nav',
    title: 'Next / Previous reply start the neighbouring reply, and a 30 s skip length is used',
    async run(t) {
      t.serve = (res) => whole(res, clip(70));
      const at = (id, n) => (x) => x.gpt.clicks[id] === n && x.audio?.rid === `ra-${n === 2 ? 3 : id.slice(1)}` && playing(x) && x.audio.pos > 0.2 && x.audio.duration !== null;
      await t.click('#read-m1');
      await t.until('reply 1 to play', at('m1', 1));
      await t.click(`#${PLAYER_ID} .reply-next`);
      let s = await t.until('reply 2 to play', at('m2', 1));
      t.check(s.gpt.clicks.m1 === 1, 'reply 1 was not pressed again');
      await t.click(`#${PLAYER_ID} .reply-previous`);
      s = await t.until('reply 1 to play again', at('m1', 2));
      const from = s.audio.pos;
      await t.script(`document.querySelector('#${PLAYER_ID} .skip-option[data-skip="30"]').click(); true`);
      await t.click(`#${PLAYER_ID} .skip-forward`);
      s = await t.until('the 30 s skip to land', (x) => !!x.audio && x.audio.pos > from + 26, 5);
      t.check(s.audio.pos < from + 30 + 3.2 + 1.5, `about 30 s on (from ${from.toFixed(1)} to ${s.audio.pos.toFixed(1)} s)`);
      commonChecks(t, s);
    },
  },
  {
    name: 'reply-nav-long',
    title: 'Next / Previous reply reach replies ChatGPT took off the page, or whose buttons it has not drawn, skipping none',
    async run(t) {
      t.serve = (res) => whole(res, clip(20));
      await t.script(virtualPage([['v1', 6000], ['v2', 60], ['v3', 5000], ['v4', 60], ['v5', 60]]));
      await t.click('#read-v1');
      const on = (n) => (x) => x.audio?.rid === `ra-${n}` && playing(x) && x.audio.pos > 0.2 && x.audio.duration !== null;
      await t.until('reply 1 to play', on(1));
      await t.script('window.__toTop(); true'); // reading its beginning: its own buttons are gone
      await sleep(600);
      const want = { v1: 1, v2: 0, v3: 0, v4: 0, v5: 0 };
      let n = 1;
      const press = async (button, id) => {
        await t.click(`#${PLAYER_ID} .${button}`);
        want[id]++;
        n++;
        const s = await t.until(`${button} to play ${id}`, on(n), 9);
        for (const key of Object.keys(want)) t.check(s.gpt.clicks[key] === want[key], `${button} to ${id}: ${key} pressed ${want[key]} times (${s.gpt.clicks[key]})`);
        return s;
      };
      await press('reply-next', 'v2');
      await press('reply-next', 'v3');
      await press('reply-next', 'v4');
      await press('reply-previous', 'v3');
      await press('reply-previous', 'v2');
      await press('reply-previous', 'v1');
      // The user scrolling takes the page back: the search stops
      await t.script(`window.__toTop(); true`);
      await sleep(600);
      await t.script(`document.querySelector('#${PLAYER_ID} .reply-next').click();
        document.getElementById('box').dispatchEvent(new WheelEvent('wheel', { deltaY: 10, bubbles: true })); true`);
      await sleep(2000);
      const s = await t.snap();
      t.check(s.gpt.clicks.v2 === want.v2, 'scrolling by hand cancelled the search');
      commonChecks(t, s);
    },
  },
  {
    name: 'autoplay-long',
    title: 'Autoplay goes on to a long reply whose buttons are not drawn, and past one that has none',
    async run(t) {
      t.serve = (res) => whole(res, clip(3));
      await t.script(`localStorage.setItem('chatgpt-read-aloud-controls:prefs', ${JSON.stringify(JSON.stringify({ speed: 1, volume: 1, muted: false, continuous: true, followAlong: true }))}); true`);
      await t.script(virtualPage([['v1', 6000], ['v2', 60], ['v3', 5000], ['v4', 60, 'none'], ['v5', 60]]));
      await t.click('#read-v1');
      await t.until('reply 1 to play', (x) => playing(x));
      await t.script('window.__toTop(); true');
      const s = await t.until('the last reply to end and the player to close', (x) => x.gpt.clicks.v5 === 1 && closed(x), 35);
      const want = { v1: 1, v2: 1, v3: 1, v4: 0, v5: 1 };
      for (const key of Object.keys(want)) t.check(s.gpt.clicks[key] === want[key], `${key} was read ${want[key]} times (${s.gpt.clicks[key]})`);
      commonChecks(t, s);
    },
  },
  {
    name: 'autoplay-far',
    title: "Autoplay's own long scroll is over before the next clip starts (later, it reads as the user scrolling and stops following)",
    async run(t) {
      t.serve = (res) => whole(res, clip(3));
      await t.script(`localStorage.setItem('chatgpt-read-aloud-controls:prefs', ${JSON.stringify(JSON.stringify({ speed: 1, volume: 1, muted: false, continuous: true, followAlong: true }))}); true`);
      await t.script(virtualPage([['v1', 60], ['v2', 5000, 'always']]));
      await t.script('window.__toTop(); true');
      await sleep(400);
      await t.script(`window.__late = 0; window.__moved = 0;
        document.getElementById('box').addEventListener('scroll', () => {
          window.__moved++;
          if (document.getElementById('${AUDIO_ID}')?.dataset.requestId === 'ra-2') window.__late++;
        }); true`);
      await t.click('#read-v1');
      await t.until('reply 2 to play', (x) => x.gpt.clicks.v2 === 1 && playing(x) && x.audio.pos > 1.2, 12);
      const s = await t.snap();
      const { moved, late } = await t.script('({ moved: window.__moved, late: window.__late })');
      t.check(moved > 0, 'the page went to reply 2');
      t.check(late <= 1, `no glide once its clip started (${late} scroll events)`);
      commonChecks(t, s);
    },
  },
  {
    name: 'retry-far',
    title: "Try again finds the reply's own Read aloud when ChatGPT has taken it off the page",
    async run(t) {
      // The first download breaks at 4 s; the second is whole
      let first = true;
      t.serve = (res) => {
        if (!first) return whole(res, clip(8));
        first = false;
        res.writeHead(200, { 'content-type': 'audio/aac' });
        res.write(clip(4));
      };
      await t.script(virtualPage([['v1', 6000], ['v2', 60], ['v3', 5000]]));
      await t.click('#read-v1');
      await t.until('about 4 s to arrive', (x) => playing(x) && x.audio.end > 3.5);
      await t.script('window.__toTop(); true'); // reading from its beginning: the button is far below
      await sleep(400);
      t.responses[0].destroy();
      await t.until('the error, with Try again', (x) => !x.audio && !!x.ui.error && x.ui.retry, 12);
      t.check(!(await t.script("!!document.getElementById('read-v1')")), 'its Read aloud is not in the page');
      await t.click(`#${PLAYER_ID} .error-message .retry-button`);
      const s = await t.until('the reply to play again', (x) => x.audio?.rid === 'ra-2' && playing(x) && x.audio.pos > 0.2, 8);
      t.check(s.gpt.clicks.v1 === 2 && s.gpt.clicks.v2 === 0, `only that reply was pressed (${JSON.stringify(s.gpt.clicks)})`);
    },
  },
  {
    name: 'autoplay-hidden',
    title: 'Autoplay in a hidden page never skips a reply whose button is not drawn: it waits, and goes on when the page is back',
    async run(t) {
      t.serve = (res) => whole(res, clip(3));
      await t.script(`localStorage.setItem('chatgpt-read-aloud-controls:prefs', ${JSON.stringify(JSON.stringify({ speed: 1, volume: 1, muted: false, continuous: true, followAlong: false }))}); true`);
      // Reply 2's end is just past the view, and reply 3 near enough to be in the page
      const view = await t.script('window.innerHeight');
      await t.script(virtualPage([['v1', 60], ['v2', view - 235], ['v3', 60, 'always'], ['v4', 5000]]));
      await t.script('window.__toTop(); true');
      await sleep(400);
      const drawn = await t.script("[!!document.getElementById('read-v2'), !!document.getElementById('read-v3')]");
      t.check(!drawn[0] && drawn[1], `reply 2's button is not drawn, reply 3's is (${drawn})`);
      await t.click('#read-v1');
      await t.until('reply 1 to play', (x) => playing(x));
      await t.chrome.cdp.send('Target.createTarget', { url: 'about:blank' });
      const hidden = await t.until('the page to be hidden', (x) => x.visibility === 'hidden', 3).catch(() => null);
      if (!hidden) return { skip: 'this headless Chrome did not hide the page when another tab opened' };
      await t.until('reply 1 to end', (x) => x.events.some((e) => e.type === 'ended'), 8);
      await sleep(2500);
      let s = await t.snap();
      t.check(s.gpt.clicks.v2 === 0 && s.gpt.clicks.v3 === 0, `nothing is read out of order while hidden (${JSON.stringify(s.gpt.clicks)})`);
      await t.chrome.cdp.send('Target.activateTarget', { targetId: t.chrome.targetId });
      await t.until('the page to be shown again', (x) => x.visibility === 'visible', 5);
      s = await t.until('reply 2 to play once the page is back', (x) => x.gpt.clicks.v2 === 1 && x.audio?.rid === 'ra-2' && playing(x), 12);
      t.check(s.gpt.clicks.v3 === 0, 'reply 3 has not been read yet');
    },
  },
  {
    name: 'reply-nav-loading',
    title: 'Next reply works while the current one is still loading',
    async run(t) {
      let first = true;
      t.serve = (res) => {
        if (!first) return whole(res, clip(6));
        first = false; // reply 1 never gets an answer
      };
      await t.click('#read-m1');
      await t.until('the player to open, loading', (x) => !!x.ui?.open && x.ui.disabled);
      await t.click(`#${PLAYER_ID} .reply-next`);
      const s = await t.until('reply 2 to play', (x) => x.audio?.rid === 'ra-2' && playing(x) && x.audio.pos > 0.2);
      t.check(s.gpt.clicks.m1 === 1 && s.gpt.clicks.m2 === 1, 'each reply was pressed once');
      commonChecks(t, s);
    },
  },
  {
    name: 'hidden',
    title: 'a hidden page keeps downloading and playing, and shortcuts still work',
    async run(t) {
      // 1 s at once, then the rest in pieces, so appends happen while hidden
      t.serve = (res) => {
        res.writeHead(200, { 'content-type': 'audio/aac' });
        res.write(clip(1));
        let sent = 1;
        const more = setInterval(() => {
          if (res.destroyed) return clearInterval(more);
          if (sent >= 7) {
            clearInterval(more);
            return res.end();
          }
          res.write(clip(0.5, sent));
          sent += 0.5;
        }, 200);
      };
      await t.click('#read-m1');
      let s = await t.until('playback to start', (x) => playing(x) && x.audio.pos > 0.3);
      const rid = s.audio.rid;
      // Another tab comes to the front, which hides this page
      await t.chrome.cdp.send('Target.createTarget', { url: 'about:blank' });
      const hidden = await t.until('the page to be hidden', (x) => x.visibility === 'hidden', 3).catch(() => null);
      if (!hidden) return { skip: 'this headless Chrome did not hide the page when another tab opened' };
      const before = await t.snap();
      const startedAt = Date.now();
      await sleep(2500);
      s = await t.snap();
      const wall = (Date.now() - startedAt) / 1000;
      const advanced = s.audio ? s.audio.pos - before.audio.pos : 0;
      t.check(s.visibility === 'hidden', 'the page is still hidden');
      t.check(advanced > wall * 0.6 && advanced < wall * 1.3, `audio keeps real time while hidden (${advanced.toFixed(2)} s of audio in ${wall.toFixed(2)} s)`);
      // Not asserted: how hard Chrome throttles is its own business. Printed so
      // the run says what "hidden" meant. The much harsher throttling of a page
      // hidden for minutes cannot be shown in a run this short.
      t.note(`while hidden, the page's 50 ms timer fired ${s.ticks - before.ticks} times in ${wall.toFixed(1)} s (about ${Math.round(wall * 20)} when not throttled)`);
      // The play/pause and rewind shortcuts, delivered as the service worker does
      t.check((await t.script('window.__shortcut("play-pause")')) === true, 'the player takes the play-pause shortcut while hidden');
      s = await t.until('the shortcut to pause the audio', (x) => !!x.audio && x.audio.paused, 3);
      const pausedAt = s.audio.pos;
      t.check((await t.script('window.__shortcut("rewind")')) === true, 'the player takes the rewind shortcut while hidden');
      s = await t.until('the rewind shortcut to move back', (x) => !!x.audio && x.audio.pos < pausedAt - 1, 3);
      t.check(s.audio.paused, 'rewinding does not start a paused clip');
      await t.script('window.__shortcut("play-pause")');
      s = await t.until('the shortcut to resume the audio', (x) => playing(x) && x.audio.pos > s.audio.pos + 0.3, 5);
      s = await t.until('the clip to end and the player to close, all while hidden', closed, 20);
      t.check(s.visibility === 'hidden', 'the page stayed hidden to the end');
      t.check(s.maxPos[rid] >= 6.5, `it played to its end while hidden (reached ${s.maxPos[rid]} s of 7)`);
      t.check(t.requests === 1, `exactly one request was sent (${t.requests})`);
      commonChecks(t, s);
    },
  },
  {
    name: 'resume',
    title: 'after a drop at 8 s, Try again picks up a little before, with one new request and nothing from the beginning',
    async run(t) {
      t.serve = (res, n) => {
        res.writeHead(200, { 'content-type': 'audio/aac' });
        res.write(n === 0 ? clip(8) : clip(1.5)); // the second download is held short of the place
      };
      await savedSettings(t, { speed: 2 }); // (keeps the run short)
      let s = await dropAt(t, 8);
      const first = Object.keys(s.maxPos)[0];
      const stoppedAt = s.maxPos[first];
      t.check(stoppedAt >= 7.5, `the first clip played out to about 8 s (reached ${stoppedAt})`);
      await t.click(`#${PLAYER_ID} .error-message .retry-button`);
      s = await t.until('the new clip to be attached and waiting', (x) => !!x.audio && x.audio.rid !== first && x.ui.open && !x.ui.disabled && /Buffering/.test(x.ui.notice), 8);
      const rid = s.audio.rid;
      const place = s.audio.pos;
      t.check(place > stoppedAt - 7 && place < stoppedAt - 3, `the playhead is a few seconds before where it stopped (at ${place} s, stopped at ${stoppedAt} s)`);
      t.check(!s.audio.paused && s.audio.end < place, `it is waiting for audio that has not arrived, not paused (buffered to ${s.audio.end} s)`);
      t.check(!s.ui.error, 'waiting is a status, not an error');
      // While the download is short of the place: silence, and the playhead stays
      s = await t.never('audio from the beginning, or the playhead moving', (x) => x.minPlayed[rid] !== undefined || !x.audio || Math.abs(x.audio.pos - place) > 0.05, 1.5);
      t.check(t.requests === 2, `Try again made exactly one new request (${t.requests} in total)`);
      t.responses[1].end(clip(8.5, 1.5)); // the rest arrives
      s = await t.until('playback to pick up at the place', (x) => playing(x) && x.audio.pos > place + 0.4 && !x.ui.notice, 8);
      t.check(s.minPlayed[rid] >= place - 0.1, `nothing before the place was played (first sound at ${s.minPlayed[rid]} s, place ${place} s)`);
      s = await t.until('the player to say that it resumed', (x) => /Resumed near where it stopped/.test(x.ui.status), 4);
      t.check(s.gpt.settled[1] === 'resolved 200', `ChatGPT got a normal answer to the new request (${s.gpt.settled[1]})`);
      // Starting over is one press away
      await t.click(`#${PLAYER_ID} .skip-backward`);
      s = await t.until('the skip back button to go back to the start', (x) => !!x.audio && x.audio.pos < 2, 4);
      s = await t.until('playback to carry on from there', (x) => playing(x) && x.audio.pos > s.audio.pos + 0.3, 4);
      t.check(t.requests === 2 && s.gpt.clicks.m1 === 2, `nothing more was pressed or sent (${t.requests} requests, ${s.gpt.clicks.m1} presses)`);
      commonChecks(t, s, { allowWarnings: [FAILED_LINE] });
    },
  },
  {
    name: 'resume-shorter',
    title: 'a new clip shorter than the old position plays from its start to its end',
    async run(t) {
      t.serve = (res, n) => {
        if (n > 0) return whole(res, clip(2));
        res.writeHead(200, { 'content-type': 'audio/aac' });
        res.write(clip(8));
      };
      await savedSettings(t, { speed: 2 }); // (keeps the run short)
      let s = await dropAt(t, 8);
      const first = Object.keys(s.maxPos)[0];
      await t.click(`#${PLAYER_ID} .error-message .retry-button`);
      s = await t.until('the short clip to play', (x) => playing(x) && x.audio.rid !== first && x.audio.pos > 0.3 && x.audio.pos < 2.1, 8);
      const rid = s.audio.rid;
      t.check(!/Resumed/.test(s.ui.status), `it does not claim to have resumed (status "${s.ui.status}")`);
      s = await t.until('the clip to end and the player to close', closed, 10);
      t.check(s.minPlayed[rid] < 0.5 && s.maxPos[rid] >= 1.6, `it played from its start to its end (${s.minPlayed[rid]} to ${s.maxPos[rid]} s of 2)`);
      const ended = s.events.find((e) => e.type === 'ended' && e.rid === rid);
      const began = s.events.find((e) => e.type === 'playing' && e.rid === rid);
      t.check(!!ended && !!began && ended.at - began.at > 0.6, 'it ended only after it had played, not at once');
      t.check(t.requests === 2, `one new request (${t.requests} in total)`);
      commonChecks(t, s, { allowWarnings: [FAILED_LINE] });
    },
  },
  {
    name: 'resume-again',
    title: 'a second failure keeps the place, and the third try resumes at it',
    async run(t) {
      t.serve = (res, n) => {
        if (n === 2) return whole(res, clip(12));
        res.writeHead(200, { 'content-type': 'audio/aac' });
        res.write(n === 0 ? clip(8) : clip(1.5));
      };
      await savedSettings(t, { speed: 2 });
      let s = await dropAt(t, 8);
      const first = Object.keys(s.maxPos)[0];
      await t.click(`#${PLAYER_ID} .error-message .retry-button`);
      s = await t.until('the second clip to be attached and waiting', (x) => !!x.audio && x.audio.rid !== first && x.ui.open && !x.ui.disabled && x.audio.end > 1, 8);
      const second = s.audio.rid;
      const place = s.audio.pos;
      t.check(place > 2 && place < 5, `it waits at the place (${place} s)`);
      t.responses[1].destroy(); // the second download breaks before it gets there
      const brokeAt = Date.now();
      s = await t.until('the error to come back, with Try again', (x) => !x.audio && !!x.ui.error && x.ui.retry, 20);
      t.note(`the error came back ${((Date.now() - brokeAt) / 1000).toFixed(1)} s after the second download broke`);
      t.check(s.minPlayed[second] === undefined, 'the second clip never sounded');
      await t.click(`#${PLAYER_ID} .error-message .retry-button`);
      s = await t.until('the third clip to play', (x) => playing(x) && x.audio.rid !== second && x.audio.pos > place + 0.4 && !x.ui.error, 8);
      const third = s.audio.rid;
      t.check(Math.abs(s.minPlayed[third] - place) < 0.3, `it starts at the same place, not earlier with each try (first sound at ${s.minPlayed[third]} s, place ${place} s)`);
      t.check(t.requests === 3 && s.gpt.clicks.m1 === 3, `one request per press (${t.requests} requests, ${s.gpt.clicks.m1} presses)`);
      commonChecks(t, s, { allowWarnings: [FAILED_LINE] });
    },
  },
  {
    name: 'long-clip',
    title: 'a clip longer than the browser can buffer: End finishes it, and Home starts it again',
    async run(t) {
      t.serve = (res) => whole(res, longClip(LONG_FRAMES));
      await t.click('#read-m1');
      let s = await t.until('the whole clip to download', (x) => playing(x) && x.audio.duration !== null && x.audio.duration > LONG_SECONDS - 1);
      t.check(s.audio.end < LONG_SECONDS - 60, `only a part of it is buffered (to ${s.audio.end} s of ${LONG_SECONDS.toFixed(0)})`);
      const rid = s.audio.rid;
      await barKey(t, 'End');
      // (the player closes a second after the end)
      s = await t.until('the clip to end', (x) => x.events.some((e) => e.type === 'ended' && e.rid === rid));
      await barKey(t, 'Home');
      await t.script(`document.getElementById('${AUDIO_ID}').play(); true`);
      await t.until('playback from the start again', (x) => playing(x) && x.audio.pos > 0.3 && x.audio.pos < 60);
      await t.script(`document.getElementById('${AUDIO_ID}').currentTime = ${LONG_SECONDS - 1}; true`);
      s = await t.until('the clip to end again and the player to close', closed);
      t.check(t.requests === 1, `exactly one request was sent (${t.requests})`);
      commonChecks(t, s);
    },
  },
  {
    name: 'long-drop',
    title: 'a long clip whose download broke: Home still plays from the start, and the end is where the audio ran out',
    async run(t) {
      t.serve = (res) => {
        res.writeHead(200, { 'content-type': 'audio/aac' });
        res.write(longClip(LONG_FRAMES));
      };
      await t.click('#read-m1');
      await t.until('the buffer to fill', (x) => playing(x) && x.audio.end > 600);
      // (while a clip streams, Chrome lets the playhead go only as far as is buffered)
      await t.script(`document.getElementById('${AUDIO_ID}').currentTime = 600; true`);
      await t.until('playback at 600 s, with the start freed', (x) => playing(x) && x.audio.pos > 600.3 && x.audio.end > LONG_SECONDS - 5);
      t.responses[0].destroy();
      let s = await t.until('the download to fail', (x) => x.warnings.some((w) => FAILED_LINE.test(w)));
      await barKey(t, 'Home');
      s = await t.until('playback from the start', (x) => !!x.ui.error || (playing(x) && x.audio.pos > 0.5 && x.audio.pos < 60));
      t.check(!s.ui.error, `going back is not the end of the audio (${s.ui.error})`);
      for (const to of [800, LONG_SECONDS - 1.5]) {
        await t.script(`document.getElementById('${AUDIO_ID}').currentTime = ${to}; true`);
        await t.until(`playback at ${to} s`, (x) => playing(x) && x.audio.pos > to && x.audio.end > LONG_SECONDS - 5);
      }
      s = await t.until('the error once the audio really ran out', (x) => !x.audio && !!x.ui.error && x.ui.retry);
      t.check(t.requests === 1, `exactly one request was sent (${t.requests})`);
      commonChecks(t, s, { allowWarnings: [FAILED_LINE] });
    },
  },
  {
    name: 'copy-details',
    title: 'Copy details puts one line of codes and numbers on the clipboard',
    async run(t) {
      t.serve = (res) => {
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end('{"detail":"private words from the server"}');
      };
      await t.click('#read-m1');
      let s = await t.until('the error with both actions', (x) => !!x.ui?.error && x.ui.retry && x.ui.copy === 'Copy details');
      await t.click(`#${PLAYER_ID} .error-message .copy-details`);
      s = await t.until('the action to say Copied', (x) => x.ui.copy === 'Copied' && x.copied.some((c) => c.text), 4);
      const { via, text } = s.copied.find((c) => c.text);
      t.note(`copied by ${via}: ${text}`);
      t.check(
        /^\[ChatGPT Read Aloud Controls\] read-aloud failed: stage=response status=429 cause=http after=\d+\.\ds bytes=0 vlane browser=[A-Za-z-]+\/\d+$/.test(text),
        `the line is the console line plus the browser (got "${text}")`,
      );
      // (the two scripts name their version themselves: here the player's is the stub's)
      const words = (line) => line.replace(/ v\S+( browser=\S+)?$/, '');
      t.check(s.warnings.some((w) => words(w) === words(text)), 'it says what the console printed');
      t.check(!/127\.0\.0\.1|synthesize|m1|ra-|private|reply/i.test(text), 'no address, id or text in it');
      t.check(s.ui.retry && /limiting requests/.test(s.ui.error), 'the error and Try again are still there');
      s = await t.until('the action to be named again', (x) => x.ui.copy === 'Copy details', 5);
      t.check(t.requests === 1, `copying sends nothing (${t.requests} requests)`);
      commonChecks(t, s, { allowWarnings: [FAILED_LINE] });
    },
  },
  {
    name: 'settings-first',
    title: 'the saved volume, mute and speed are set before the first sound',
    async run(t) {
      t.serve = (res) => whole(res, clip(3));
      await savedSettings(t, { speed: 1.5, volume: 0.3, muted: true });
      await t.click('#read-m1');
      let s = await t.until('the clip to play', (x) => playing(x) && x.audio.pos > 0.3);
      const starts = s.events.filter((e) => e.type === 'play' || e.type === 'playing');
      t.check(starts.length > 0, 'the element reported that it started');
      for (const e of starts) {
        t.check(e.volume === 0.3 && e.muted === true && e.rate === 1.5, `at "${e.type}" the settings were already on (volume ${e.volume}, muted ${e.muted}, speed ${e.rate})`);
      }
      commonChecks(t, s);
    },
  },
  {
    name: 'early-click',
    title: 'a Read aloud pressed before the player loaded still gets the player',
    latePlayer: true,
    async run(t) {
      t.serve = (res) => whole(res, clip(6));
      await t.click('#read-m1');
      let s = await t.until('the clip to play', (x) => playing(x) && x.audio.pos > 0.4);
      t.check(s.ui === null, 'audio is playing and there is no player yet');
      await t.script('window.__loadPlayer()');
      s = await t.until('the player to attach to the clip already playing', (x) => !!x.ui?.open && !x.ui.disabled && x.ui.playLabel === 'Pause', 6);
      t.check(playing(s) && !s.ui.error, 'the clip plays on, with no error');
      await t.click(`#${PLAYER_ID} .play-pause-button`);
      s = await t.until('the play button to pause it', (x) => !!x.audio && x.audio.paused, 4);
      await t.click(`#${PLAYER_ID} .close-button`);
      s = await t.until('Close to remove the audio and hide the player', closed, 5);
      t.check(s.playingNow === 0 && t.requests === 1, 'nothing plays, and nothing was sent');
      commonChecks(t, s);
    },
  },
  {
    name: 'own-exception',
    title: 'an exception in the extension\'s own playback setup still plays the clip and answers ChatGPT',
    async run(t) {
      t.serve = (res) => whole(res, clip(3));
      await t.script(`window.MediaSource = class { static isTypeSupported() { return true; } constructor() { throw new TypeError('broken on purpose'); } }; true`);
      await t.click('#read-m1');
      let s = await t.until('the clip to play', (x) => playing(x) && x.audio.pos > 0.3 && !x.ui.error, 8);
      const rid = s.audio.rid;
      t.check(s.gpt.settled[0] === 'resolved 200', `ChatGPT got a normal answer (${s.gpt.settled[0]})`);
      s = await t.until('the clip to end and the player to close', closed, 14);
      t.check(s.maxPos[rid] >= 2.5, `it played to its end from the full download (reached ${s.maxPos[rid]} s of 3)`);
      t.check(t.requests === 1, `exactly one request was sent (${t.requests})`);
      commonChecks(t, s, { allowWarnings: [/playback setup failed \(TypeError\)/] });
    },
  },
];

// ---- Running ----

async function startServer(scripts, run) {
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(page({ late: url.searchParams.has('late') }));
    } else if (scripts[url.pathname]) {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      res.end(scripts[url.pathname]);
    } else if (url.pathname === '/backend-api/synthesize') {
      const n = run.requests++;
      run.responses.push(res);
      res.on('error', () => {}); // a scenario may cut the connection on purpose
      run.serve(res, n);
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}

async function attempt(scenario, chromePath, scripts) {
  const started = Date.now();
  const run = new Run();
  let chrome = null;
  let server = null;
  try {
    server = await startServer(scripts, run);
    chrome = await launchChrome(chromePath, { allowAutoplay: scenario.allowAutoplay !== false });
    run.chrome = chrome;
    await run.cdp('Page.enable');
    await run.cdp('Runtime.enable');
    await run.cdp('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/${scenario.latePlayer ? '?late' : ''}` });
    await run.until('the page and the player to load', (s) => !!s.ui || !!scenario.latePlayer, 15);
    const result = await scenario.run(run);
    return { ok: true, skip: result?.skip ?? null, notes: run.notes, seconds: (Date.now() - started) / 1000 };
  } catch (error) {
    const expected = error instanceof Failure;
    return {
      ok: false,
      reason: expected ? error.message : String(error?.stack ?? error),
      last: run.last,
      notes: run.notes,
      seconds: (Date.now() - started) / 1000,
    };
  } finally {
    for (const res of run.responses) res.destroy();
    server?.closeAllConnections();
    server?.close();
    chrome?.cdp.close();
    await chrome?.stop();
  }
}

function describeFailure(result) {
  const lines = [`      ${result.reason.split('\n').join('\n      ')}`];
  const s = result.last;
  if (s) {
    lines.push(`      requests sent: ${s.requests}; ChatGPT's promise: ${JSON.stringify(s.gpt?.settled)}`);
    lines.push(`      audio: ${JSON.stringify(s.audio)}`);
    lines.push(`      player: ${JSON.stringify(s.ui)}`);
    lines.push(`      reached: ${JSON.stringify(s.maxPos)}; most elements playing at once: ${s.maxPlaying}`);
    if (s.places?.length) lines.push(`      places to resume at (null: forgotten): ${JSON.stringify(s.places)}`);
    if (s.events?.length) lines.push(`      events: ${s.events.map((e) => `${e.at}s ${e.rid} ${e.type}@${e.pos}`).join(', ')}`);
    if (s.warnings?.length) lines.push(`      warnings: ${JSON.stringify(s.warnings)}`);
    if (s.errors?.length) lines.push(`      errors: ${JSON.stringify(s.errors)}`);
  }
  return lines.join('\n');
}

// Before anything else: is this a Chrome that can do what the extension needs?
// A browser without AAC in MediaSource would send every clip down the
// whole-clip fallback, and scenarios could pass without testing streaming.
async function preflight(chromePath) {
  const chrome = await launchChrome(chromePath, { allowAutoplay: true });
  try {
    const { product } = await chrome.cdp.send('Browser.getVersion');
    const result = await chrome.cdp.send(
      'Runtime.evaluate',
      { expression: `typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported('audio/aac')`, returnByValue: true },
      chrome.sessionId,
    );
    return { product, aac: result.result.value === true };
  } finally {
    chrome.cdp.close();
    await chrome.stop();
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--list')) {
    for (const s of scenarios) console.log(`${s.name.padEnd(18)} ${s.title}`);
    return 0;
  }
  const onlyAt = args.indexOf('--only');
  const only = onlyAt >= 0 ? (args[onlyAt + 1] ?? '').split(',').filter(Boolean) : null;
  const unknown = (only ?? []).filter((name) => !scenarios.some((s) => s.name === name));
  if (unknown.length) throw new Error(`no such scenario: ${unknown.join(', ')} (see --list)`);
  const chosen = only ? scenarios.filter((s) => only.includes(s.name)) : scenarios;

  if (typeof WebSocket === 'undefined') throw new Error('this needs Node 22 or newer (built-in WebSocket)');
  if (!existsSync(FIXTURE)) throw new Error(`fixture missing: ${FIXTURE}`);
  fixtureFrames = adtsFrames(readFileSync(FIXTURE));
  if (fixtureFrames.length < 100) throw new Error(`fixture ${FIXTURE} is not the expected ADTS/AAC clip (${fixtureFrames.length} frames)`);
  const scripts = servedScripts();
  const chromePath = findChrome();

  const started = Date.now();
  const { product, aac } = await preflight(chromePath);
  console.log(`playback lane: ${product} (${chromePath})`);
  console.log(`build: ${DIST}; ${JOBS} at a time; wait limits x${SLOW}`);
  if (!aac) {
    console.log(
      "\nFAIL  MediaSource.isTypeSupported('audio/aac') is false in this browser.\n" +
        '      The extension streams ChatGPT\'s AAC through MediaSource, so this lane needs a Chrome with AAC:\n' +
        '      Google Chrome has it, plain Chromium builds do not. Install Google Chrome or set CHROME_PATH.\n' +
        '\nPLAYBACK LANE: FAIL (nothing was tested)',
    );
    return 1;
  }
  console.log("MediaSource.isTypeSupported('audio/aac'): true\n");

  // Longest first, a few at a time, each in its own Chrome
  const order = { 'stall-forever': 0, hidden: 1 };
  const queue = chosen.slice().sort((a, b) => (order[a.name] ?? 9) - (order[b.name] ?? 9));
  const results = new Map();
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(JOBS, queue.length) }, async () => {
      while (next < queue.length) {
        const scenario = queue[next++];
        let result = await attempt(scenario, chromePath, scripts);
        let firstFailure = null;
        if (!result.ok) {
          // One retry absorbs a machine hiccup. It is always said out loud,
          // and a real problem fails both times.
          firstFailure = result;
          result = await attempt(scenario, chromePath, scripts);
        }
        results.set(scenario.name, { ...result, firstFailure });
        const status = !result.ok ? 'FAIL' : result.skip ? 'SKIP' : 'PASS';
        const lines = [`${status}  ${scenario.name}: ${scenario.title} (${result.seconds.toFixed(1)} s)`];
        if (result.skip) lines.push(`      skipped: ${result.skip}`);
        for (const note of result.notes) lines.push(`      note: ${note}`);
        if (firstFailure) {
          lines.push(result.ok ? '      RETRIED: the first attempt failed, the second passed. The first failure was:' : '      Both attempts failed. First attempt:');
          lines.push(describeFailure(firstFailure));
          if (!result.ok) lines.push('      Second attempt:', describeFailure(result));
        }
        console.log(lines.join('\n'));
        // Shown on the run's page in GitHub Actions: a pass, but worth a look
        if (process.env.GITHUB_ACTIONS && firstFailure && result.ok) console.log(`::warning::${scenario.name} passed only on the retry`);
      }
    }),
  );

  const all = [...results.values()];
  const failed = all.filter((r) => !r.ok).length;
  const skipped = all.filter((r) => r.ok && r.skip).length;
  const retried = all.filter((r) => r.ok && r.firstFailure).length;
  const passed = all.length - failed - skipped;
  console.log(
    `\n${passed} passed, ${failed} failed, ${skipped} skipped` +
      `${retried ? `, ${retried} passed only on the retry` : ''} in ${((Date.now() - started) / 1000).toFixed(0)} s`,
  );
  // In CI nothing may be skipped: the hidden-page scenarios are the only
  // stand-in for listening with the screen off (RT-134)
  const bad = failed > 0 || (!!process.env.CI && skipped > 0);
  console.log(bad ? 'PLAYBACK LANE: FAIL' : 'PLAYBACK LANE: PASS');
  return bad ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(`playback lane could not run: ${error?.message ?? error}`);
    process.exit(1);
  },
);
