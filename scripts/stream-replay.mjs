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
const GATE_WRONG_SHARE = 0.03; // at most this share of playback time on the wrong sentence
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
  let steps = 0; // playback steps once the clip is actually playing (p <= duration)
  let wrongSteps = 0; // the highlighted sentence differs from the offline-correct one
  let missingSteps = 0; // nothing highlighted while the offline map would show a sentence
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
    if (p <= duration) {
      let correct = 0; // the sentence the finished-clip map would highlight here
      for (let i = 0; i < finalTimes.length; i++) if (finalTimes[i] <= p + 0.05) correct = i;
      steps++;
      if (index < 0) {
        if (correct >= 1) missingSteps++; // playing a real sentence but showing nothing
      } else if (index !== correct) {
        wrongSteps++; // showing a different sentence than the finished map would
      }
    }
  }
  const times = Array.from(aligner.times());
  const decided = Array.from(aligner.decided());
  let frozen = 0;
  let within = 0;
  let badPaceLocks = 0;
  let early = 0; // froze earlier than the finished map
  let late = 0; // froze later than the finished map
  for (let i = 1; i < times.length; i++) {
    if (!decided[i]) continue;
    frozen++;
    const diff = times[i] - finalTimes[i];
    if (Math.abs(diff) <= 0.5) within++;
    if (finalTimes[i] > 0 && Math.abs(diff) / finalTimes[i] > PACE_LOCK_TOLERANCE) badPaceLocks++;
    if (diff < -0.05) early++;
    else if (diff > 0.05) late++;
  }
  // A run that never acquired (froze nothing) scores 0%, not 100% — it fails.
  const pctWithin = frozen ? within / frozen : 0;
  const wrongShare = steps ? wrongSteps / steps : 0;
  const m = aligner.metrics();
  const pass =
    frozen > 0 &&
    pctWithin >= GATE_WITHIN &&
    backwardMoves === 0 &&
    badPaceLocks === 0 &&
    wrongShare <= GATE_WRONG_SHARE;
  return {
    frozen,
    interior: times.length - 1,
    pctWithin,
    backwardMoves,
    badPaceLocks,
    early,
    late,
    wrongShare,
    missingShare: steps ? missingSteps / steps : 0,
    firstHighlightAt,
    status: m.status,
    lostCount: m.lostCount,
    pass,
  };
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
  console.log('| fixture | look-ahead | frozen/interior | within 0.5s | backward | bad pace locks | early/late | wrong | missing | gate |');
  console.log('|---|---|---|---|---|---|---|---|---|---|');
  for (const r of results) {
    if (r.skipped) {
      console.log(`| ${r.fixture} | ${r.lookahead}s | — | — | — | — | — | — | — | ${r.skipped} |`);
      continue;
    }
    console.log(
      `| ${r.fixture} | ${r.lookahead}s | ${r.frozen}/${r.interior} | ${pct(r.pctWithin)} | ${r.backwardMoves} | ${r.badPaceLocks} | ${r.early}/${r.late} | ${pct(r.wrongShare)} | ${pct(r.missingShare)} | ${r.pass ? 'PASS' : 'FAIL'} |`,
    );
  }
  console.log(
    `\n${allPass ? 'ALL FIXTURES PASS' : 'SOME FIXTURES FAILED'} the gate ` +
      `(>=95% within 0.5s, 0 backward moves, 0 pace locks >15%, <=${(GATE_WRONG_SHARE * 100).toFixed(0)}% wrong-highlight time).`,
  );
  console.log(
    'Columns: early/late = frozen boundaries that landed before/after the finished map;\n' +
      'wrong = share of playback time the highlighted sentence differed from the finished map;\n' +
      'missing = share of playback time nothing was highlighted while a sentence was playing\n' +
      '(includes the pre-acquisition warm-up, which shows nothing by design).\n' +
      'Look-ahead is how far the analysed frontier leads the playhead. The real decoder always\n' +
      'leads by seconds, so look-ahead 0 (frontier == playhead) is a pessimistic floor with no\n' +
      'downstream context to disambiguate comma vs sentence pauses; look-ahead >=2 is representative.',
  );
}
window.close();
// A diagnostic/regression tool: exit non-zero if any fixture misses the gate,
// so a regression is caught, while the required CI gates stay pnpm test /
// type-check / lint / build+check_release / lane.
process.exit(allPass ? 0 : 1);
