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
  // CJK (Japanese): Intl.Segmenter splits on 。; ideographs/kana weigh 3× a
  // letter. Captured from base 47ba0b2.
  cjk: {
    text: '猫が好きです。犬も好きです。鳥も大好きです。',
    duration: 4.5,
    pauses: [[1.0, 1.55], [2.6, 3.15]],
    expected: [{ start: 0, end: 7, time: 0 }, { start: 7, end: 14, time: 1.5 }, { start: 14, end: 22, time: 3.1 }],
  },
  // Multiple paragraphs (a '\n' between blocks). Captured from base 47ba0b2.
  'multi-paragraph': {
    text: 'First paragraph has a sentence. And a second one here.\nSecond paragraph starts now. It wraps things up.',
    duration: 12,
    pauses: [[2.6, 3.2], [5.8, 6.4], [8.9, 9.5]],
    expected: [
      { start: 0, end: 32, time: 0 },
      { start: 32, end: 54, time: 3.1500000000000004 },
      { start: 55, end: 84, time: 6.3500000000000005 },
      { start: 84, end: 103, time: 9.45 },
    ],
  },
  // A long (10-sentence) reply. Captured from base 47ba0b2.
  long: {
    text: 'Sentence one is here. Sentence two follows it. Sentence three keeps going. Sentence four adds more. Sentence five is halfway. Sentence six continues on. Sentence seven is next. Sentence eight nears the end. Sentence nine is almost there. Sentence ten finishes up.',
    duration: 20,
    pauses: [[1.8, 2.2], [3.8, 4.2], [5.8, 6.2], [7.8, 8.2], [9.8, 10.2], [11.8, 12.2], [13.8, 14.2], [15.8, 16.2], [17.8, 18.2]],
    expected: [
      { start: 0, end: 22, time: 0 },
      { start: 22, end: 47, time: 2.1500000000000004 },
      { start: 47, end: 75, time: 4.15 },
      { start: 75, end: 100, time: 6.15 },
      { start: 100, end: 126, time: 8.149999999999999 },
      { start: 126, end: 153, time: 10.149999999999999 },
      { start: 153, end: 177, time: 12.149999999999999 },
      { start: 177, end: 207, time: 14.149999999999999 },
      { start: 207, end: 238, time: 16.15 },
      { start: 238, end: 263, time: 18.15 },
    ],
  },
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

// ---- I4 confidence gate (locking), with a real playhead and look-ahead ----

// Feed the clip through at a given look-ahead and playback step, with a real
// playhead, like the live poll. Returns the aligner.
function playThrough(a, pauses, duration, { lookahead = 2, step = 0.25 } = {}) {
  for (let p = 0; p <= duration + step; p += step) {
    const to = Math.min(duration, p + lookahead);
    a.update(pauses.filter(([, e]) => e <= to + 0.03), to, p);
  }
  return a;
}

test('I4: a boundary matched to a long pace-consistent pause locks as soon as the playhead passes', (t) => {
  const app = loadModule();
  t.after(app.close);
  const weights = equalWeights(9);
  const { pauses } = synth({ weights, pace: 0.08, pauseLen: 0.7 }); // long, on-pace pauses
  const a = app.window.makeStreamAligner(weights);
  // Acquire with the first few boundaries analysed, playhead still at the start.
  a.update(pauses.filter(([, e]) => e <= 7), 7, 0);
  assert.equal(a.status, 'tracking');
  // Playhead just past boundary 1 (time 2); analysed only a hair past it, well
  // under the 1.5 s confirm window — a long/on-pace pause still locks at once.
  a.update(pauses.filter(([, e]) => e <= 2.2), 2.2, 2.1);
  assert.equal(Array.from(a.decided())[1], true, 'confident boundary locks immediately (no 1.5 s wait)');
});

test('I4: a low-confidence boundary (short, displaced pause) waits ~1.5 s of extra audio before locking', (t) => {
  const app = loadModule();
  t.after(app.close);
  const weights = equalWeights(6); // trueTime 0,2,4,6,8,10 — boundary 5 is the LAST
  // Normal 0.6 s pauses for boundaries 1–4; boundary 5 (the last, so nothing
  // downstream pulls it onto pace) has only a SHORT (0.3 s) pause displaced a
  // second early (ends 9.05 => time 9.0, expected 10.0): low confidence, so its
  // highlight must wait for confirmation.
  const pauses = [
    [1.45, 2.05],
    [3.45, 4.05],
    [5.45, 6.05],
    [7.45, 8.05],
    [8.75, 9.05],
  ];
  const a = app.window.makeStreamAligner(weights);
  a.update(pauses.filter(([, e]) => e <= 8.2), 8.2, 0); // acquire on boundaries 1–4
  assert.equal(a.status, 'tracking');
  a.update(pauses.filter(([, e]) => e <= 8.2), 8.2, 7.5); // lock boundaries 1–3
  // Playhead just past boundary 5's displaced time (9.0); analysed only to 9.2,
  // under 9.0 + 1.5 — the short, off-pace boundary must NOT lock yet.
  a.update(pauses.filter(([, e]) => e <= 9.2), 9.2, 9.1);
  assert.equal(Array.from(a.decided())[5], false, 'held: short + off-pace boundary waits');
  // 1.5 s more audio analysed past it: it locks (confirmed).
  a.update(pauses.filter(([, e]) => e <= 10.6), 10.6, 9.1);
  assert.equal(Array.from(a.decided())[5], true, 'locks once ~1.5 s of extra audio confirms it');
});

test('I4: an estimate-committed boundary (no pause, on-pace) locks at once via the pace-error arm', (t) => {
  const app = loadModule();
  t.after(app.close);
  const weights = equalWeights(9);
  // Drop boundary 2's pause entirely: it is committed at its on-pace estimate
  // (pace error ~0), so it is confident and locks the moment the playhead passes.
  const { pauses } = synth({ weights, pace: 0.08 });
  const without2 = pauses.filter((_, i) => i !== 1); // pauses are for boundaries 1..8; drop #2
  const a = app.window.makeStreamAligner(weights);
  a.update(without2.filter(([, e]) => e <= 13), 13, 0); // acquire on a wide window (5 matched of 6)
  assert.equal(a.status, 'tracking');
  a.update(without2.filter(([, e]) => e <= 13), 13, 4.1); // playhead just past boundary 2 (time 4)
  assert.equal(Array.from(a.decided())[2], true, 'on-pace estimate boundary locks immediately');
});

test('lost: a clip whose pauses stop fitting the text goes quiet mid-stream', (t) => {
  const app = loadModule();
  t.after(app.close);
  const weights = equalWeights(14);
  // Pauses that lurch a full second early/late every sentence: the DP can match
  // too few of them to stay confident, so the match-count arm of the lost gate
  // trips. (The separate pace-error arm is exercised by the next test.)
  const pace = 0.08;
  const pauses = [];
  for (let i = 1; i < weights.length; i++) {
    const base = i * 25 * pace;
    const end = base + (i % 2 ? -1 : 1) + 0.05;
    pauses.push([end - 0.6, end]);
  }
  pauses.sort((x, y) => x[1] - y[1]);
  const a = app.window.makeStreamAligner(weights);
  playThrough(a, pauses, 14 * 25 * pace + 1, { lookahead: 2 });
  assert.equal(a.status, 'lost', 'an alignment it cannot keep confident goes quiet');
});

test('lost: the median pace-error arm trips (boundaries still match, but off-pace)', (t) => {
  const app = loadModule();
  t.after(app.close);
  const weights = equalWeights(14);
  const pace = 0.08;
  const expected = 25 * pace; // 2.0 s between equal-weight boundaries
  // Long (1 s) pauses, so every boundary locks (pause >= 0.45 s), but the gaps
  // alternate 0.55x and 1.45x of expected: each is matched, so the match-count
  // arm stays satisfied, yet the median pace error (~45%) exceeds 40% — the
  // pace arm must trip.
  let time = 0;
  const pauses = [];
  for (let i = 1; i < weights.length; i++) {
    time += (i % 2 ? 0.55 : 1.45) * expected;
    pauses.push([time - 1 + 0.05, time + 0.05]);
  }
  const a = app.window.makeStreamAligner(weights);
  playThrough(a, pauses, time + 1, { lookahead: 2 });
  assert.equal(a.status, 'lost', 'off-pace-but-matched boundaries trip the pace arm');
});

test('noisy data, real playhead, look-ahead 2 s: frozen boundaries are close and never move backward', (t) => {
  const app = loadModule();
  t.after(app.close);
  const weights = equalWeights(12);
  const pace = 0.08;
  // Realistic noise: each sentence pause jittered up to ±0.12 s, plus a comma
  // pause roughly mid-sentence.
  const rand = (() => { let s = 99; return () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff); })();
  const trueTime = weights.map((_, i) => i * 25 * pace);
  const pauses = [];
  for (let i = 1; i < weights.length; i++) {
    const end = trueTime[i] + (rand() - 0.5) * 0.24 + 0.05;
    pauses.push([end - 0.6, end]);
    if (rand() > 0.5) { const m = (trueTime[i - 1] + trueTime[i]) / 2; pauses.push([m - 0.3, m]); } // comma
  }
  pauses.sort((x, y) => x[1] - y[1]);
  const duration = trueTime[11] + 1;
  const a = app.window.makeStreamAligner(weights);
  // Step like the poll, tracking the highlighted index for backward moves.
  let prev = -1;
  for (let p = 0; p <= duration + 0.25; p += 0.25) {
    const to = Math.min(duration, p + 2);
    a.update(pauses.filter(([, e]) => e <= to + 0.03), to, p);
    const times = Array.from(a.times());
    const decided = Array.from(a.decided());
    let idx = -1;
    for (let i = 0; i < times.length; i++) if (decided[i] && times[i] <= p + 0.05) idx = i;
    if (idx >= 0 && prev >= 0) assert.ok(idx >= prev, `highlight never goes backward (${idx} >= ${prev})`);
    if (idx >= 0) prev = Math.max(prev, idx);
  }
  const t2 = Array.from(a.times());
  const d2 = Array.from(a.decided());
  // Reference: the OFFLINE final-map alignment of the same weights/pauses (what
  // the completed clip would show) — the same target the replay gate uses.
  const total = weights.reduce((x, y) => x + y, 0);
  const offline = Array.from(app.window.align(weights, pauses, { rate: duration / total, duration }));
  let frozen = 0;
  let close = 0;
  for (let i = 1; i < weights.length; i++) {
    if (!d2[i]) continue;
    frozen++;
    if (Math.abs(t2[i] - offline[i]) <= 0.5) close++;
  }
  assert.ok(frozen >= 8, `most boundaries froze (${frozen})`);
  // No backward move is the hard guarantee (asserted in the loop above). With
  // only a 2 s lead over the playhead and comma noise, the frozen positions
  // track the offline map closely but not perfectly (they converge as the lead
  // grows — see the replay gate at look-ahead 10).
  assert.ok(close / frozen >= 0.8, `>=80% of frozen boundaries within 0.5 s of the offline map at a 2 s lead (${close}/${frozen})`);
});
