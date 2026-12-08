// Unit tests for the sentence aligner (src/index.ts): the module-scope
// helpers `splitSentences`, `align`, `timeSentences` and the streaming
// `StreamAligner`. The script is eval'd in global (non-module) scope, so these
// are reachable on `window` (like `timeSentences` / `speechWeight` already are).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import ts from 'typescript';

const code = ts.transpileModule(readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;

// A bare page with just enough faked globals that the content script's
// constructor runs without throwing; we only exercise the pure helpers.
function loadModule() {
  const dom = new JSDOM('<!DOCTYPE html><body></body>', {
    url: 'https://chatgpt.com/c/test',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  window.chrome = { runtime: { id: 'test', onMessage: { addListener() {} } }, i18n: { getMessage: () => '', getUILanguage: () => 'en' } };
  window.eval(code);
  return { window, close: () => window.close() };
}

// Golden fixtures: the exact output of the pre-refactor `timeSentences`. The
// split/align refactor MUST keep these byte-identical (design A).
const GOLDEN = {
  'two-simple': {
    text: 'Tea began in ancient China. It spread west much later.',
    duration: 4,
    pauses: [[1.9, 2.3]],
    expected: [{ start: 0, end: 28, time: 0 }, { start: 28, end: 54, time: 2.25 }],
  },
  'three-comma': {
    text: 'Alpha beta gamma delta epsilon. Zeta eta theta, iota kappa lambda. Omicron pi rho sigma tau.',
    duration: 9,
    pauses: [[2.4, 3.2], [4.3, 4.6], [5.3, 6.1]],
    expected: [
      { start: 0, end: 32, time: 0 },
      { start: 32, end: 67, time: 3.1500000000000004 },
      { start: 67, end: 92, time: 6.05 },
    ],
  },
  'pace-decides': {
    text: 'Alpha beta gamma delta. Epsilon zeta eta theta.',
    duration: 4,
    pauses: [[1.7, 2.05], [2.3, 3.3]],
    expected: [{ start: 0, end: 24, time: 0 }, { start: 24, end: 47, time: 1.9999999999999998 }],
  },
  'end-clamp': {
    text: 'One two three four five six seven eight nine. End.',
    duration: 2.5,
    pauses: [[2.2, 2.48]],
    expected: [{ start: 0, end: 46, time: 0 }, { start: 46, end: 50, time: 2 }],
  },
  'no-pauses': {
    text: 'First sentence here is longer. Second one follows along. Third wraps it all up nicely now.',
    duration: 7,
    pauses: [],
    expected: [
      { start: 0, end: 31, time: 0 },
      { start: 31, end: 57, time: 2.4241245136186773 },
      { start: 57, end: 90, time: 4.457846952010377 },
    ],
  },
  'rate-too-slow': { text: 'Short one. Another short.', duration: 60, pauses: [[1, 2]], expected: null },
  'one-sentence': { text: 'Only a single sentence here.', duration: 3, pauses: [], expected: null },
};

test('golden: the split + align refactor keeps timeSentences byte-identical', (t) => {
  const app = loadModule();
  t.after(app.close);
  for (const [name, f] of Object.entries(GOLDEN)) {
    const out = app.window.timeSentences(f.text, f.duration, f.pauses);
    const got = out && Array.from(out, (s) => ({ start: s.start, end: s.end, time: s.time }));
    assert.deepEqual(got, f.expected, name);
  }
});

test('splitSentences returns the same offsets timeSentences uses, cached per text', (t) => {
  const app = loadModule();
  t.after(app.close);
  const text = GOLDEN['three-comma'].text;
  const parts = Array.from(app.window.splitSentences(text), (p) => ({ start: p.start, end: p.end }));
  assert.deepEqual(parts, [
    { start: 0, end: 32 },
    { start: 32, end: 67 },
    { start: 67, end: 92 },
  ]);
  // Cached: the same text returns the same array identity (no re-segmenting)
  assert.equal(app.window.splitSentences(text), app.window.splitSentences(text));
});

test('align with no frozen boundaries and unbounded analysis equals the final path', (t) => {
  const app = loadModule();
  t.after(app.close);
  const text = GOLDEN['three-comma'].text;
  const parts = app.window.splitSentences(text);
  const weights = Array.from(parts, (p) => app.window.speechWeight(text.slice(p.start, p.end)));
  const total = weights.reduce((a, b) => a + b, 0);
  const duration = 9;
  const times = app.window.align(weights, GOLDEN['three-comma'].pauses, { rate: duration / total, duration });
  assert.deepEqual(Array.from(times), [0, 3.1500000000000004, 6.05]);
});

// ---- Streaming aligner (StreamAligner via window.makeStreamAligner) ----

// Build a synthetic clip: `n` sentences of the given weights, a true speaking
// pace (s per weight), and a sentence pause of `pauseLen` before each boundary.
// Returns the boundary true times and the full usable pause list.
function synth({ weights, pace = 0.08, pauseLen = 0.6 }) {
  const before = [];
  weights.reduce((sum, w) => (before.push(sum), sum + w), 0);
  const trueTime = before.map((w) => w * pace); // boundary start in the clip
  const pauses = [];
  for (let i = 1; i < weights.length; i++) {
    const end = trueTime[i] + 0.05; // player subtracts PHRASE_LEAD_IN_S (0.05)
    pauses.push([end - pauseLen, end]);
  }
  return { before, trueTime, pauses };
}
const equalWeights = (n, w = 25) => Array.from({ length: n }, () => w);

test('stream: acquires the pace from the partials, then freezes boundaries forward', (t) => {
  const app = loadModule();
  t.after(app.close);
  const weights = equalWeights(9); // true times 0,2,4,...,16 at pace 0.08
  const { trueTime, pauses } = synth({ weights });
  const a = app.window.makeStreamAligner(weights);
  const upTo = (to) => a.update(pauses.filter(([, e]) => e <= to + 0.03), to);

  upTo(3); // only one boundary visible: cannot acquire
  assert.equal(a.status, 'acquiring');
  assert.deepEqual(Array.from(a.decided()).slice(1), [false, false, false, false, false, false, false, false]);

  upTo(7); // three boundaries (2,4,6): enough to lock the pace
  assert.equal(a.status, 'tracking', 'acquired once three boundaries are inside the audio');
  const d1 = Array.from(a.decided());
  const t1 = Array.from(a.times());
  assert.ok(d1[1] && d1[2] && d1[3], 'the first three boundaries are decided');
  assert.ok(!d1[5], 'a boundary past the analysed frontier is not decided');
  for (const i of [1, 2, 3]) assert.ok(Math.abs(t1[i] - trueTime[i]) < 0.01, `boundary ${i} time ${t1[i]} ~ ${trueTime[i]}`);

  upTo(17); // the whole clip analysed
  const t2 = Array.from(a.times());
  for (const i of [1, 2, 3]) assert.equal(t2[i], t1[i], `boundary ${i} frozen (I1): ${t2[i]} vs ${t1[i]}`);
  assert.ok(Array.from(a.decided()).slice(1, 9).every(Boolean), 'all interior boundaries decided once fully analysed');
});

test('stream: nothing is decided before the pace is acquired (I3 / design F)', (t) => {
  const app = loadModule();
  t.after(app.close);
  const weights = equalWeights(9);
  const { pauses } = synth({ weights });
  const a = app.window.makeStreamAligner(weights);
  a.update(pauses.filter(([, e]) => e <= 5), 5); // < 3 boundaries
  assert.equal(a.status, 'acquiring');
  assert.ok(Array.from(a.decided()).slice(1).every((d) => d === false), 'no interior boundary decided while acquiring');
});

test('stream: no false pace lock when only two boundaries are visible', (t) => {
  const app = loadModule();
  t.after(app.close);
  const weights = equalWeights(9);
  const { pauses } = synth({ weights });
  const a = app.window.makeStreamAligner(weights);
  a.update(pauses.filter(([, e]) => e <= 5), 5); // boundaries 2,4 only
  assert.equal(a.status, 'acquiring', 'fewer than three boundaries never locks a pace');
});

test('stream: refuses early when the audio already outruns the text', (t) => {
  const app = loadModule();
  t.after(app.close);
  const weights = equalWeights(4, 5); // total weight 20; 10 s analysed => 0.5 s/weight >> band
  const a = app.window.makeStreamAligner(weights);
  a.update([], 10);
  assert.equal(a.refused, true, 'analysed/total over the band ceiling refuses');
  assert.ok(Array.from(a.decided()).slice(1).every((d) => !d));
});

test('stream: a boundary once frozen never moves, even as the pace is refreshed (I1)', (t) => {
  const app = loadModule();
  t.after(app.close);
  const weights = equalWeights(12);
  const { pauses } = synth({ weights, pace: 0.08 });
  const a = app.window.makeStreamAligner(weights);
  a.update(pauses.filter(([, e]) => e <= 7), 7);
  assert.equal(a.status, 'tracking');
  const frozen = Array.from(a.times());
  for (let to = 9; to <= 25; to += 2) a.update(pauses.filter(([, e]) => e <= to + 0.03), to);
  const later = Array.from(a.times());
  for (const i of [1, 2, 3]) assert.equal(later[i], frozen[i], `boundary ${i} stayed frozen`);
});

test('stream: goes quiet (lost) when the pauses stop matching the text', (t) => {
  const app = loadModule();
  t.after(app.close);
  const weights = equalWeights(14);
  const { pauses, trueTime } = synth({ weights, pace: 0.08 });
  const a = app.window.makeStreamAligner(weights);
  a.update(pauses.filter(([, e]) => e <= 7), 7);
  assert.equal(a.status, 'tracking');
  const bad = pauses.slice(0, 3); // keep only the early good ones; no new matches
  for (let to = 9; to <= trueTime[13] + 2; to += 2) a.update(bad, to);
  assert.equal(a.status, 'lost', 'drifted alignment goes quiet until the final map');
});
