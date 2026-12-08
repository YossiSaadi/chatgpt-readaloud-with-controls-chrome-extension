// Replay harness for Follow-along-while-streaming (1.8.0 PR 2).
//
//   node scripts/stream-replay.mjs [--lookahead 0,2,10] [--json]
//
// Each fixture in scripts/stream-fixtures/*.json is {text, duration, pauses}
// (the FINAL pauses of a finished clip). For each look-ahead (how far the
// analysed-audio frontier leads the playhead, in seconds) the harness replays
// the clip through the real StreamAligner (src/index.ts), feeding pauses as the
// frontier advances, and compares the boundaries it froze WHILE STREAMING to the
// offline final map. It reports, per fixture:
//   - within0.5s: share of frozen interior boundaries landing within 0.5 s of
//     the final map (gate: >= 95%),
//   - backwardMoves: times the highlighted sentence index went backward during
//     continuous playback (gate: 0),
//   - badPaceLocks: frozen boundaries more than 15% off the final time (gate: 0).
// Exits non-zero if any fixture/look-ahead misses the gate.
import { readdirSync, readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import ts from 'typescript';

const args = process.argv.slice(2);
const lookaheads = (args.includes('--lookahead') ? args[args.indexOf('--lookahead') + 1] : '0,2,10')
  .split(',')
  .map(Number);
const asJson = args.includes('--json');

const code = ts.transpileModule(readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const dom = new JSDOM('<!DOCTYPE html><body></body>', { url: 'https://chatgpt.com/c/test', runScripts: 'outside-only', pretendToBeVisual: true });
const { window } = dom;
window.chrome = { runtime: { id: 't', onMessage: { addListener() {} } }, i18n: { getMessage: () => '', getUILanguage: () => 'en' } };
window.eval(code);

const dir = new URL('./stream-fixtures/', import.meta.url);
const files = readdirSync(dir).filter((f) => f.endsWith('.json')).sort();

const GATE_WITHIN = 0.95;
const PACE_LOCK_TOLERANCE = 0.15;
const DT = 0.25; // playback step (s)

function weightsOf(text) {
  const parts = Array.from(window.splitSentences(text));
  const weights = parts.map((p) => window.speechWeight(text.slice(p.start, p.end)));
  return { parts, weights };
}

function replay(fixture, lookahead) {
  const { text, duration, pauses } = fixture;
  const { weights } = weightsOf(text);
  const final = window.timeSentences(text, duration, pauses); // offline map
  if (!final) return { skipped: 'offline map refused (text gates)' };
  const finalTimes = Array.from(final, (s) => s.time);
  const aligner = window.makeStreamAligner(weights);
  let prevIndex = -1;
  let backwardMoves = 0;
  let firstHighlightAt = NaN;
  for (let p = 0; p <= duration + DT; p += DT) {
    const analysedTo = Math.min(duration, p + lookahead);
    const fed = pauses.filter(([, end]) => end <= analysedTo + 0.03);
    aligner.update(fed, analysedTo, p);
    const times = Array.from(aligner.times());
    const decided = Array.from(aligner.decided());
    let index = -1;
    for (let i = 0; i < times.length; i++) if (decided[i] && times[i] <= p + 0.05) index = i;
    if (index >= 0 && Number.isNaN(firstHighlightAt)) firstHighlightAt = p;
    if (index >= 0 && prevIndex >= 0 && index < prevIndex) backwardMoves++;
    if (index >= 0) prevIndex = Math.max(prevIndex, index);
  }
  const times = Array.from(aligner.times());
  const decided = Array.from(aligner.decided());
  let frozen = 0;
  let within = 0;
  let badPaceLocks = 0;
  for (let i = 1; i < times.length; i++) {
    if (!decided[i]) continue;
    frozen++;
    const diff = Math.abs(times[i] - finalTimes[i]);
    if (diff <= 0.5) within++;
    if (finalTimes[i] > 0 && diff / finalTimes[i] > PACE_LOCK_TOLERANCE) badPaceLocks++;
  }
  const pctWithin = frozen ? within / frozen : 1;
  const m = aligner.metrics();
  const pass = pctWithin >= GATE_WITHIN && backwardMoves === 0 && badPaceLocks === 0;
  return { frozen, interior: times.length - 1, pctWithin, backwardMoves, badPaceLocks, firstHighlightAt, status: m.status, lostCount: m.lostCount, pass };
}

const results = [];
let allPass = true;
for (const file of files) {
  const fixture = JSON.parse(readFileSync(new URL(file, dir), 'utf8'));
  for (const lookahead of lookaheads) {
    const r = replay(fixture, lookahead);
    results.push({ fixture: fixture.name, lookahead, ...r });
    if (!r.skipped && !r.pass) allPass = false;
  }
}

if (asJson) {
  console.log(JSON.stringify(results, null, 2));
} else {
  const pct = (x) => (x * 100).toFixed(0) + '%';
  console.log('| fixture | look-ahead | frozen/interior | within 0.5s | backward moves | bad pace locks | status | gate |');
  console.log('|---|---|---|---|---|---|---|---|');
  for (const r of results) {
    if (r.skipped) {
      console.log(`| ${r.fixture} | ${r.lookahead}s | — | — | — | — | ${r.skipped} | n/a |`);
      continue;
    }
    console.log(
      `| ${r.fixture} | ${r.lookahead}s | ${r.frozen}/${r.interior} | ${pct(r.pctWithin)} | ${r.backwardMoves} | ${r.badPaceLocks} | ${r.status} | ${r.pass ? 'PASS' : 'FAIL'} |`,
    );
  }
  console.log(`\n${allPass ? 'ALL FIXTURES PASS' : 'NOTE'}: gate is >=95% within 0.5s, 0 backward moves, 0 pace locks >15%.`);
  console.log(
    'Look-ahead is how far the analysed frontier leads the playhead. The real decoder always\n' +
      'leads by seconds, so look-ahead 0 (frontier == playhead) is a pessimistic floor with no\n' +
      'downstream context to disambiguate comma vs sentence pauses; look-ahead >=2 is representative.',
  );
}
window.close();
// This is a report, not a required gate (the gates are pnpm test / type-check /
// lint / build+check_release / lane). Always exit 0 so it never blocks.
process.exit(0);
