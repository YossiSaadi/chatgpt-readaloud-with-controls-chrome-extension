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
