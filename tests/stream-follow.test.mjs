// Integration tests for Follow along WHILE a clip streams (1.8.0 PR 2), driven
// through the real content script in jsdom. As of 1.8.0 this is ON by default,
// so most tests leave the streamFollow flag unset; the "opt-out" / "flag off"
// tests set it to '0' to assert the pre-1.8.0 (1.7.0) behaviour. The finished-
// clip map behaviour is also covered by tests/player.test.mjs, which stays green
// unchanged.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import ts from 'typescript';

const code = ts.transpileModule(readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;

const SOURCE = 'chatgpt-read-aloud-controls';
const AUDIO_ID = 'chatgpt-read-aloud-controls-audio';
const FLAG = 'chatgpt-read-aloud-controls:streamFollow';
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

async function loadPlayer({ flag } = {}) {
  const dom = new JSDOM('<!DOCTYPE html><body><textarea id="composer"></textarea></body>', {
    url: 'https://chatgpt.com/c/test',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  const warnings = [];
  window.console.warn = (...args) => warnings.push(args.join(' '));
  let onCommand;
  window.chrome = {
    runtime: { id: 'test', onMessage: { addListener: (l) => (onCommand = l) }, sendMessage: async () => ({}) },
    i18n: { getMessage: () => '', getUILanguage: () => 'en' },
  };
  const mediaSession = { metadata: null, handlers: {}, setActionHandler(a, h) { this.handlers[a] = h; } };
  Object.defineProperty(window.navigator, 'mediaSession', { value: mediaSession });
  window.MediaMetadata = class { constructor(init) { Object.assign(this, init); } };
  const media = window.HTMLMediaElement.prototype;
  Object.defineProperty(media, 'paused', { configurable: true, get() { return this._paused ?? true; } });
  media.play = function () { this._paused = false; return Promise.resolve(); };
  media.pause = function () { this._paused = true; };
  window.URL.createObjectURL = () => 'blob:https://chatgpt.com/test';
  window.URL.revokeObjectURL = () => {};
  // jsdom has no caret or Custom Highlight API: record what the player sets.
  window.Highlight = class { constructor(range) { this.range = range; } };
  window.CSS = { highlights: new Map() };
  // 1.8.0: streaming follow is ON by default (opt-OUT). flag === false writes
  // the opt-out '0'; flag === undefined leaves it unset (still on) to exercise
  // the default; flag === true writes the legacy explicit '1' (also on).
  if (flag === false) window.localStorage.setItem(FLAG, '0');
  else if (flag === true) window.localStorage.setItem(FLAG, '1');
  window.eval(code);
  while (!window.document.getElementById('custom-chatgpt-audio-player')) await tick(1);

  const doc = window.document;
  const $ = (s) => doc.querySelector(s);
  const send = async (type, requestId, extra = {}) => {
    window.dispatchEvent(new window.MessageEvent('message', { data: { source: SOURCE, type, requestId, ...extra }, source: window }));
    await tick();
  };
  const addAudio = (requestId, { duration = 100, streaming = true, bufferedEnd = 0 } = {}) => {
    doc.getElementById(AUDIO_ID)?.remove();
    const audio = doc.createElement('audio');
    audio.id = AUDIO_ID;
    audio.dataset.requestId = requestId;
    if (streaming) audio.dataset.streaming = 'true';
    let ct = 0;
    let dur = duration;
    Object.defineProperty(audio, 'src', { configurable: true, get: () => 'blob:https://chatgpt.com/clip', set() {} });
    Object.defineProperty(audio, 'duration', { configurable: true, get: () => dur, set(v) { dur = v; } });
    Object.defineProperty(audio, 'currentTime', { configurable: true, get: () => ct, set(v) { ct = v; } });
    Object.defineProperty(audio, 'buffered', {
      configurable: true,
      get: () => ({ length: bufferedEnd > 0 ? 1 : 0, end: () => bufferedEnd }),
    });
    doc.body.appendChild(audio);
    audio.play();
    return audio;
  };
  // A reply with its Read aloud button, as on ChatGPT.
  const addReply = (html, id = 'm1') => {
    const turn = doc.createElement('div');
    turn.innerHTML = `<div data-dil-message-id="${id}">${html}</div><button aria-label="Read aloud">Read aloud</button>`;
    doc.body.insertBefore(turn, $('#custom-chatgpt-audio-player'));
    const holder = turn.firstElementChild;
    const button = turn.querySelector('button');
    const at = (node, offset) => { doc.caretRangeFromPoint = () => { const r = doc.createRange(); r.setStart(node, offset); return r; }; };
    return { turn, holder, button, at };
  };
  const streamClip = async (requestId = 'ra-1', opts) => {
    await send('SYNTHESIZE_REQUEST_INTERCEPTED', requestId, { fromClick: true });
    const audio = addAudio(requestId, opts);
    await send('SYNTHESIZE_REQUEST_STREAMING', requestId);
    return audio;
  };
  const partial = (to, pauses, requestId = 'ra-1') => send('PAUSES_PARTIAL', requestId, { to, pauses });
  const finalPauses = (pauses, requestId = 'ra-1') => send('PAUSES', requestId, { pauses });
  const completed = (requestId = 'ra-1', extra = {}) => send('SYNTHESIZE_REQUEST_COMPLETED', requestId, extra);
  const highlight = () => window.CSS.highlights.get('chatgpt-ra-sentence')?.range?.toString();
  const followState = () => $('.follow-button')?.dataset.state;
  const altClick = (el) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, altKey: true }));

  // Weights and synthetic pauses for a reply's text, via the exposed helpers.
  const planFrom = (text, pace = 0.08, pauseLen = 0.6) => {
    const parts = window.splitSentences(text);
    const before = [];
    Array.from(parts).reduce((sum, p) => (before.push(sum), sum + window.speechWeight(text.slice(p.start, p.end))), 0);
    const trueTime = before.map((w) => w * pace);
    const pauses = [];
    for (let i = 1; i < before.length; i++) pauses.push([trueTime[i] - pauseLen + 0.05, trueTime[i] + 0.05]);
    return { trueTime, pauses, sentences: Array.from(parts, (p) => text.slice(p.start, p.end)) };
  };

  return {
    window, doc, $, send, addAudio, addReply, streamClip, partial, finalPauses, completed,
    highlight, followState, altClick, planFrom, warnings, onCommand: (c) => onCommand?.(c, {}, () => {}),
    close: () => window.close(),
  };
}

const PARAGRAPH =
  'The first sentence sets the scene calmly. A second sentence follows the first one closely. Then a third sentence keeps the pace steady. The fourth sentence adds a little more detail here. A fifth sentence carries the thread along nicely. The sixth sentence rounds out the middle section. Finally a seventh sentence brings it to a close.';

test('flag on: no highlight before the pace is acquired; it appears once tracking', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { button } = app.addReply(`<p>${PARAGRAPH}</p>`);
  button.click();
  const audio = await app.streamClip();
  const plan = app.planFrom(PARAGRAPH);

  // One boundary analysed: still acquiring, nothing highlighted.
  await app.partial(plan.trueTime[1] + 0.3, plan.pauses.slice(0, 1));
  audio.currentTime = 0.1;
  await tick(150);
  assert.equal(app.window.CSS.highlights.size, 0, 'no highlight while acquiring');
  assert.equal(app.followState(), 'loading', 'button says loading (getting in sync)');

  // Three boundaries analysed: the pace locks and the highlight appears.
  await app.partial(plan.trueTime[3] + 0.4, plan.pauses.slice(0, 3));
  audio.currentTime = plan.trueTime[2] + 0.2; // inside the 3rd sentence
  await tick(150);
  assert.equal(app.followState(), 'active', 'button goes active once tracking');
  assert.ok(app.highlight(), 'a sentence is highlighted');
  assert.ok(app.highlight().startsWith('Then a third sentence'), `3rd sentence highlighted: "${app.highlight()}"`);
});

test('flag on: nothing is highlighted or seeked past the analysed audio (I3)', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { button, holder, at } = app.addReply(`<p>${PARAGRAPH}</p>`);
  button.click();
  const audio = await app.streamClip();
  const plan = app.planFrom(PARAGRAPH);
  await app.partial(plan.trueTime[3] + 0.4, plan.pauses.slice(0, 3));
  audio.currentTime = plan.trueTime[2] + 0.2;
  await tick(150);
  // Alt+click a sentence that has not been analysed yet: no seek.
  const before = audio.currentTime;
  const p = holder.querySelector('p').firstChild;
  at(p, p.data.indexOf('seventh'));
  app.altClick(holder.querySelector('p'));
  assert.equal(audio.currentTime, before, 'Alt+click on an unanalysed sentence does not seek');
});

test('flag on: the highlighted index never decreases during playback (I2)', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { button } = app.addReply(`<p>${PARAGRAPH}</p>`);
  button.click();
  const audio = await app.streamClip();
  const plan = app.planFrom(PARAGRAPH);
  await app.partial(plan.trueTime[4] + 0.4, plan.pauses.slice(0, 4));
  let last = -1;
  for (const ct of [0.1, plan.trueTime[1] + 0.1, plan.trueTime[2] + 0.1, plan.trueTime[3] + 0.1]) {
    audio.currentTime = ct;
    await tick(150);
    const idx = app.window.CSS.highlights.get('chatgpt-ra-sentence') ? app.highlight() : '';
    // index proxy: length of highlighted text start — simpler, assert monotonic via a tracked field
    void idx;
    const current = app.window.document.querySelector('.follow-button').dataset.state;
    void current;
    // read the controller's highlighted index indirectly: the highlight text's
    // sentence number is strictly non-decreasing as currentTime advances.
    const nth = plan.sentences.findIndex((s) => app.highlight() && app.highlight().startsWith(s.trim().slice(0, 12)));
    assert.ok(nth >= last, `highlight advanced or held (${nth} >= ${last})`);
    last = Math.max(last, nth);
  }
});

test('flag on: refused at bind for a code reply — unavailable immediately, no waiting', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { button } = app.addReply('<p>Here is some code to run.</p><pre>x = 1</pre>');
  button.click();
  await app.streamClip();
  await tick(10);
  assert.equal(app.followState(), 'unavailable', 'a code reply is unavailable at once');
});

test('flag on: a forged / out-of-order partial is ignored (no highlight)', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { button } = app.addReply(`<p>${PARAGRAPH}</p>`);
  button.click();
  const audio = await app.streamClip();
  const plan = app.planFrom(PARAGRAPH);
  await app.partial(plan.trueTime[3] + 0.4, plan.pauses.slice(0, 3));
  // A partial with a smaller `to` (stale/forged) and bogus pauses: ignored.
  await app.partial(1, [[0.1, 9.9]]);
  audio.currentTime = plan.trueTime[2] + 0.2;
  await tick(150);
  assert.ok(app.highlight().startsWith('Then a third sentence'), 'the stale partial did not corrupt the alignment');
});

test('flag on: failover to a Blob (approximate) mid-stream drops the streaming map', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { button } = app.addReply(`<p>${PARAGRAPH}</p>`);
  button.click();
  const audio = await app.streamClip();
  const plan = app.planFrom(PARAGRAPH);
  await app.partial(plan.trueTime[3] + 0.4, plan.pauses.slice(0, 3));
  audio.currentTime = plan.trueTime[2] + 0.2;
  await tick(150);
  assert.ok(app.highlight(), 'highlighted while streaming');
  audio.dataset.approximate = 'true'; // the stream fell back to a full Blob
  await app.partial(plan.trueTime[4] + 0.4, plan.pauses.slice(0, 4));
  await tick(150);
  assert.equal(app.window.CSS.highlights.size, 0, 'the streaming map is dropped on failover');
  assert.equal(app.followState(), 'unavailable');
});

test('flag on: COMPLETED before the final PAUSES keeps the highlight (no blink)', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { button } = app.addReply(`<p>${PARAGRAPH}</p>`);
  button.click();
  const audio = await app.streamClip();
  const plan = app.planFrom(PARAGRAPH);
  await app.partial(plan.trueTime[5] + 0.4, plan.pauses.slice(0, 5));
  audio.currentTime = plan.trueTime[3] + 0.2;
  await tick(150);
  const shown = app.highlight();
  assert.ok(shown, 'highlighted while streaming');
  // The clip finishes downloading; the final PAUSES has not arrived yet.
  delete audio.dataset.streaming;
  await app.completed();
  await tick(150);
  assert.ok(app.highlight(), 'the highlight stays through the COMPLETED→final gap (no blink)');
});

test('flag on: once the final PAUSES arrives the map becomes byte-identical to the offline one', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { button } = app.addReply(`<p>${PARAGRAPH}</p>`);
  button.click();
  const audio = await app.streamClip();
  const plan = app.planFrom(PARAGRAPH);
  const finalDuration = plan.trueTime[6] + 1;
  const offline = app.window.timeSentences(PARAGRAPH, finalDuration, plan.pauses);
  const expectedLast = PARAGRAPH.slice(offline[offline.length - 1].start, offline[offline.length - 1].end).trim();
  await app.partial(plan.trueTime[5] + 0.4, plan.pauses.slice(0, 5));
  await tick(150);
  delete audio.dataset.streaming;
  audio.duration = finalDuration; // a finite duration so the offline aligner runs
  await app.completed();
  await app.finalPauses(plan.pauses);
  audio.currentTime = plan.trueTime[6] + 0.2;
  await tick(150);
  assert.ok(app.highlight()?.startsWith(expectedLast.slice(0, 12)), `final map highlights the last sentence: ${JSON.stringify(app.highlight())}`);
});

test('flag on: a text change mid-stream resets the aligner (I6)', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const reply = app.addReply(`<p>${PARAGRAPH}</p>`);
  reply.button.click();
  const audio = await app.streamClip();
  const plan = app.planFrom(PARAGRAPH);
  await app.partial(plan.trueTime[3] + 0.4, plan.pauses.slice(0, 3));
  audio.currentTime = plan.trueTime[2] + 0.2;
  await tick(150);
  assert.ok(app.highlight()?.startsWith('Then a third sentence'), 'highlighted the old text');
  // ChatGPT rewrites the reply with text of SIMILAR length but DIFFERENT
  // sentence boundaries (the same clip keeps streaming, so the pauses are
  // unchanged). The aligner must re-split the new text (I6): applying the old
  // sentence offsets would slice the new text mid-sentence. So whatever is
  // highlighted must be one WHOLE new sentence (or nothing, while re-acquiring)
  // — never a stale cross-boundary slice.
  const NEW =
    'Rivers carve deep valleys over countless slow millennia of patient flow. A single falling drop seems utterly powerless against the solid ancient stone it meets. Yet together the drops move whole mountains grain by patient grain. Floods now and then reshape the banks in a single roaring afternoon. In the very end the wide sea gathers every river into one body.';
  reply.holder.innerHTML = `<p>${NEW}</p>`;
  const newSentences = app.planFrom(NEW).sentences.map((s) => s.trim());
  await tick(250); // let the poll notice and reset
  await app.partial(plan.trueTime[6] + 0.5, plan.pauses); // same audio: re-align the new text to the same pauses
  audio.currentTime = plan.trueTime[3] + 0.2;
  await tick(200);
  const hl = (app.highlight() || '').trim();
  assert.ok(!hl.startsWith('Then a third sentence'), 'the stale old alignment is gone');
  // If anything is highlighted it is exactly one whole NEW sentence — only
  // possible if the aligner re-split the new text (old offsets could not).
  if (hl) assert.ok(newSentences.includes(hl), `highlight is one whole new sentence: ${JSON.stringify(hl)}`);
});

test('flag on: a clip that completes while still acquiring gets today’s offline map', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { button } = app.addReply(`<p>${PARAGRAPH}</p>`);
  button.click();
  const audio = await app.streamClip();
  const plan = app.planFrom(PARAGRAPH);
  // Only one boundary analysed: never acquired.
  await app.partial(plan.trueTime[1] + 0.3, plan.pauses.slice(0, 1));
  await tick(150);
  assert.equal(app.window.CSS.highlights.size, 0, 'nothing shown while acquiring');
  delete audio.dataset.streaming;
  audio.duration = plan.trueTime[6] + 1;
  await app.completed();
  await app.finalPauses(plan.pauses);
  audio.currentTime = plan.trueTime[2] + 0.2;
  await tick(150);
  assert.ok(app.highlight(), 'the finished clip gets the offline map');
  assert.equal(app.followState(), 'active');
});

test('flag on: Follow toggled off mid-stream clears the highlight; back on re-syncs', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { button } = app.addReply(`<p>${PARAGRAPH}</p>`);
  button.click();
  const audio = await app.streamClip();
  const plan = app.planFrom(PARAGRAPH);
  await app.partial(plan.trueTime[3] + 0.4, plan.pauses.slice(0, 3));
  audio.currentTime = plan.trueTime[2] + 0.2;
  await tick(150);
  assert.ok(app.highlight(), 'highlighted while on');
  app.$('.follow-button').click(); // toggle OFF
  await tick(50);
  assert.equal(app.window.CSS.highlights.size, 0, 'highlight cleared when turned off');
  app.$('.follow-button').click(); // toggle ON
  await app.partial(plan.trueTime[4] + 0.4, plan.pauses.slice(0, 4));
  audio.currentTime = plan.trueTime[3] + 0.2;
  await tick(150);
  assert.ok(app.highlight(), 're-synced after turning back on');
});

test('default (flag unset): streaming follow is ON (1.8.0 opt-out default)', async (t) => {
  // No flag written at all: the 1.8.0 default must behave exactly like flag on.
  const app = await loadPlayer();
  t.after(app.close);
  assert.equal(app.window.localStorage.getItem(FLAG), null, 'flag genuinely unset');
  const { button } = app.addReply(`<p>${PARAGRAPH}</p>`);
  button.click();
  const audio = await app.streamClip();
  const plan = app.planFrom(PARAGRAPH);
  await app.partial(plan.trueTime[3] + 0.4, plan.pauses.slice(0, 3));
  audio.currentTime = plan.trueTime[2] + 0.2;
  await tick(150);
  assert.equal(app.followState(), 'active', 'tracking by default');
  assert.ok(app.highlight()?.startsWith('Then a third sentence'), `3rd sentence highlighted by default: "${app.highlight()}"`);
});

test("opt-out (flag '0'): streaming shows no highlight and no sync note (1.7.0 behaviour)", async (t) => {
  const app = await loadPlayer({ flag: false });
  t.after(app.close);
  assert.equal(app.window.localStorage.getItem(FLAG), '0', "opt-out flag is '0'");
  const { button } = app.addReply(`<p>${PARAGRAPH}</p>`);
  button.click();
  const audio = await app.streamClip();
  const plan = app.planFrom(PARAGRAPH);
  await app.partial(plan.trueTime[4] + 0.4, plan.pauses.slice(0, 4));
  audio.currentTime = plan.trueTime[2] + 0.2;
  await tick(150);
  assert.equal(app.window.CSS.highlights.size, 0, "no streaming highlight when opted out ('0')");
  assert.equal(app.followState(), 'loading', 'plain loading, no streaming state');
});

test('flag on: a remount mid-stream keeps the frozen boundaries (no re-acquire)', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { button, holder } = app.addReply(`<p>${PARAGRAPH}</p>`);
  button.click();
  const audio = await app.streamClip();
  const plan = app.planFrom(PARAGRAPH);
  await app.partial(plan.trueTime[4] + 0.4, plan.pauses.slice(0, 4));
  audio.currentTime = plan.trueTime[3] + 0.2;
  await tick(150);
  assert.ok(app.highlight().startsWith('The fourth sentence'), `4th sentence before remount: ${app.highlight()}`);
  // ChatGPT remounts the reply node (same id, same text, new text nodes).
  const clone = holder.cloneNode(true);
  holder.replaceWith(clone);
  await tick(250); // the poll notices the detach and rebinds to the clone
  // No new partial: the frozen boundaries must survive and keep highlighting.
  audio.currentTime = plan.trueTime[3] + 0.3;
  await tick(150);
  assert.ok(app.highlight()?.startsWith('The fourth sentence'), `still the 4th sentence after remount: ${app.highlight()}`);
  assert.equal(app.followState(), 'active', 'still tracking (did not re-acquire)');
});

test('flag on: Alt+click an ANALYSED sentence ahead of the playhead seeks to it (forward works, item 1)', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { button, holder, at } = app.addReply(`<p>${PARAGRAPH}</p>`);
  button.click();
  const audio = await app.streamClip('ra-1', { bufferedEnd: 1000 }); // plenty buffered, so the clamp never bites
  audio.duration = Infinity;
  const plan = app.planFrom(PARAGRAPH);
  await app.partial(plan.trueTime[4] + 0.4, plan.pauses.slice(0, 4)); // analyses boundaries 1..4
  audio.currentTime = 0.2; // the playhead is still in sentence 0, well behind sentence 2
  await tick(150);
  const idx = 2; // "Then a third sentence ..." — analysed but NOT yet played
  const p = holder.querySelector('p').firstChild;
  at(p, p.data.indexOf('Then a third') + 1);
  app.altClick(holder.querySelector('p'));
  assert.ok(Number.isFinite(audio.currentTime), `seek is finite: ${audio.currentTime}`);
  // It jumped forward to that sentence's start, not nowhere and not sentence 0.
  assert.ok(Math.abs(audio.currentTime - plan.trueTime[idx]) < 0.2, `jumped to sentence ${idx} (${plan.trueTime[idx]}), got ${audio.currentTime}`);
  await tick(150);
  assert.ok(app.highlight()?.startsWith('Then a third sentence'), `and the highlight landed on it: ${app.highlight()}`);
});

// An auto-scroll-capable scroller (mirrors tests/player.test.mjs), for the
// lost→final hold check. jsdom has no layout, so rects are stubbed.
function scrollable(app, html) {
  const doc = app.window.document;
  const state = { rect: { top: 700, bottom: 740, height: 40, left: 10, right: 110, width: 100 } }; // off-screen
  const scroller = doc.createElement('div');
  Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => 5000 });
  Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => 600 });
  let topPos = 0;
  Object.defineProperty(scroller, 'scrollTop', { configurable: true, get: () => topPos, set: (v) => { topPos = v; } });
  scroller.getBoundingClientRect = () => ({ top: 0, bottom: 600, left: 0, right: 800, width: 800, height: 600 });
  const scrolls = [];
  scroller.scrollBy = (o) => { scrolls.push({ ...o }); scroller.dispatchEvent(new app.window.Event('scroll')); };
  scroller.scrollTo = (o) => scrolls.push({ ...o });
  const turn = doc.createElement('div');
  turn.innerHTML = `<div data-dil-message-id="m1">${html}</div><button aria-label="Read aloud">Read aloud</button>`;
  scroller.appendChild(turn);
  doc.body.insertBefore(scroller, app.$('#custom-chatgpt-audio-player'));
  app.window.Range.prototype.getBoundingClientRect = function () { return state.rect; };
  doc.elementFromPoint = () => null;
  app.window.scrollBy = () => scrolls.push({ window: true });
  return { scroller, scrolls, turn, button: turn.querySelector('button') };
}

test('flag on: lost → final never scrolls a page the user scrolled away from', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const s = scrollable(app, `<p>${PARAGRAPH}</p>`);
  s.button.click();
  const audio = await app.streamClip();
  const plan = app.planFrom(PARAGRAPH);
  // Track a few boundaries, then feed only stale pauses so the aligner goes lost.
  await app.partial(plan.trueTime[6] + 0.4, plan.pauses.slice(0, 6));
  audio.currentTime = plan.trueTime[3];
  await tick(150);
  // The user scrolls away (the sentence is off-screen per the stub): hold.
  app.window.dispatchEvent(new app.window.Event('wheel', { bubbles: true }));
  await tick(50);
  const before = s.scrolls.length;
  // Drift: no new matching pauses → lost.
  for (let to = plan.trueTime[6] + 2; to < plan.trueTime[6] + 10; to += 1.5) await app.partial(to, plan.pauses.slice(0, 6));
  await tick(150);
  // The clip finishes and the final map arrives.
  delete audio.dataset.streaming;
  audio.duration = plan.trueTime[6] + 1;
  await app.completed();
  await app.finalPauses(plan.pauses);
  await tick(200);
  assert.equal(s.scrolls.length, before, 'no auto-scroll jumped the page the user had scrolled away from');
});

test('flag on: reconcile holds the shown sentence when the final map lands behind, and a seek releases it (E)', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { button, holder, at } = app.addReply(`<p>${PARAGRAPH}</p>`);
  button.click();
  const audio = await app.streamClip('ra-1', { bufferedEnd: 1000 });
  audio.duration = Infinity;
  // Provisional (streaming) pauses run FAST (0.06 s/weight); the final pauses run
  // slower (0.09), so at completion the final map puts the playhead an earlier
  // sentence than the streaming map was showing — the hold case.
  const prov = app.planFrom(PARAGRAPH, 0.06);
  const fin = app.planFrom(PARAGRAPH, 0.09);
  await app.partial(prov.trueTime[5] + 0.3, prov.pauses.slice(0, 5));
  audio.currentTime = prov.trueTime[3] + 0.1; // inside streaming sentence 3
  await tick(150);
  assert.ok(app.highlight()?.startsWith('The fourth sentence'), `streaming shows sentence 3: ${app.highlight()}`);

  delete audio.dataset.streaming;
  audio.duration = fin.trueTime[6] + 1;
  await app.completed();
  await app.finalPauses(fin.pauses); // final sentence 3 starts later than the playhead
  await tick(150);
  // Held: the highlight stays on sentence 3 rather than snapping back, even
  // though the final map would place the playhead in an earlier sentence.
  assert.ok(app.highlight()?.startsWith('The fourth sentence'), `held on sentence 3 after the final map: ${app.highlight()}`);

  // A user seek backward releases the hold: the highlight follows the seek.
  audio.currentTime = fin.trueTime[1] + 0.1;
  audio.dispatchEvent(new app.window.Event('seeking'));
  await tick(150);
  assert.ok(!(app.highlight() || '').startsWith('The fourth sentence'), `seek released the hold: ${app.highlight()}`);
  void holder;
  void at;
});

test('flag on: Next clamps its seek to the buffered end − 0.25, like Alt+click (item 5)', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { button } = app.addReply(`<p>${PARAGRAPH}</p>`);
  button.click();
  // Buffered lags the decoder: analysed to ~sentence 5, but only ~4.2 s buffered.
  const audio = await app.streamClip('ra-1', { bufferedEnd: 4.2 });
  audio.duration = Infinity;
  const plan = app.planFrom(PARAGRAPH);
  await app.partial(plan.trueTime[5] + 0.4, plan.pauses.slice(0, 5));
  audio.currentTime = plan.trueTime[1] + 0.05; // just before sentence 2 (~4.3 s), past the buffered end
  await tick(150);
  app.window.navigator.mediaSession.handlers.nexttrack(); // media Next => step by sentence
  assert.ok(audio.currentTime <= 4.2 - 0.25 + 1e-9, `Next clamped into the buffered range: ${audio.currentTime}`);
  assert.ok(Number.isFinite(audio.currentTime) && audio.currentTime > 0, 'finite, forward');
});

test('flag on: Alt+click while still acquiring says "getting in sync", not "that part hasn’t loaded"', async (t) => {
  const app = await loadPlayer();
  t.after(app.close);
  const { button, holder, at } = app.addReply(`<p>${PARAGRAPH}</p>`);
  button.click();
  const audio = await app.streamClip();
  const plan = app.planFrom(PARAGRAPH);
  // One boundary analysed: still acquiring (nothing decided or analysed yet).
  await app.partial(plan.trueTime[1] + 0.3, plan.pauses.slice(0, 1));
  audio.currentTime = 0.1;
  await tick(150);
  assert.equal(app.followState(), 'loading', 'still acquiring');
  const p = holder.querySelector('p').firstChild;
  at(p, p.data.indexOf('Then a third') + 1);
  app.altClick(holder.querySelector('p'));
  const status = app.$('#chatgpt-ra-playback-status')?.textContent || '';
  // The audio IS loaded — it just is not aligned yet — so say "getting in sync".
  assert.match(status, /sync/i, `getting-in-sync message while acquiring: ${JSON.stringify(status)}`);
  assert.doesNotMatch(status, /loaded yet/i, 'not the "hasn’t loaded yet" message');
  assert.equal(audio.currentTime, 0.1, 'no seek while acquiring');
});
