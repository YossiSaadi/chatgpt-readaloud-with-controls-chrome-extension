// Real-browser lane for the while-streaming pause analysis (src/interceptor.ts).
//
// Why: the analysis decodes AAC with a WebCodecs AudioDecoder, which jsdom/node
// cannot do — only a real browser with AAC (branded Google Chrome) can. This
// lane generates a synthetic ADTS/AAC clip with known silences, serves it to a
// page that loads the built dist/interceptor.js, mocks the synthesize request
// (served the fixture in chunks), and checks the PAUSES_PARTIAL messages the
// interceptor posts against the authoritative whole-clip PAUSES and the known
// silences.
//
// Needs Google Chrome (CHROME_PATH, or the usual macOS location). Run locally
// and in CI's `playback` job. It never touches chatgpt.com and only ever stops
// the Chrome process it launched (by PID). Playback itself is checked by
// scripts/playback-lane.mjs.
//
//   pnpm build && node scripts/browser-lane.mjs
//
// Fixtures live in scripts/lane-fixtures/ and are committed; they are
// regenerated from scratch with macOS `afconvert` when missing (see ensureFixtures).

import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const FIXTURE_DIR = join(ROOT, 'scripts', 'lane-fixtures');
const INTERCEPTOR = join(ROOT, 'dist', 'interceptor.js');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

// The clip: tone / silence / tone ... The silences END (the voice resumes) at
// these times — the phrase starts the analysis should report.
const SEGMENTS = [[1.0, 0.5], [0.4, 0], [1.2, 0.5], [0.5, 0], [1.5, 0.5], [0.4, 0], [1.0, 0.5]];
const SILENCE_ENDS = [1.4, 3.1, 5.0];
const FIXTURES = [
  { name: 'tone24', rate: 24000 },
  { name: 'tone48', rate: 48000 },
  // Paced ~1.5× real time (download slightly outruns playback), to show several
  // partials land before the clip finishes downloading.
  { name: 'tone24-paced', file: 'tone24', rate: 24000, pace: 1.5 },
];
const WITHIN = 0.03; // 30 ms
const PRIMING_SAMPLES = 2112; // AAC encoder delay; the constant offset we expect, not decode latency

function wav(rate, segs) {
  const total = segs.reduce((n, [s]) => n + Math.round(s * rate), 0);
  const data = Buffer.alloc(total * 2);
  let at = 0;
  for (const [sec, amp] of segs) {
    const n = Math.round(sec * rate);
    for (let i = 0; i < n; i++) {
      const v = amp === 0 ? 0 : Math.round(Math.sin((2 * Math.PI * 300 * (at + i)) / rate) * amp * 32767);
      data.writeInt16LE(v, (at + i) * 2);
    }
    at += n;
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

function ensureFixtures() {
  mkdirSync(FIXTURE_DIR, { recursive: true });
  for (const { name, file, rate } of FIXTURES) {
    if (file) continue; // an alias entry reuses another fixture's file
    const aac = join(FIXTURE_DIR, `${name}.aac`);
    if (existsSync(aac)) continue;
    const wavPath = join(FIXTURE_DIR, `${name}.wav`);
    writeFileSync(wavPath, wav(rate, SEGMENTS));
    const r = spawnSync('afconvert', ['-f', 'adts', '-d', `aac@${rate}`, wavPath, aac], { stdio: 'inherit' });
    rmSync(wavPath, { force: true });
    if (r.status !== 0) throw new Error(`afconvert failed for ${name}; install macOS audio tools or commit the fixture`);
  }
}

// Whole ADTS frames in a buffer (same walk as the interceptor): the "frames in".
function countFrames(b) {
  let at = 0, n = 0;
  while (at + 7 <= b.length && b[at] === 0xff && (b[at + 1] & 0xf6) === 0xf0) {
    const len = ((b[at + 3] & 0x03) << 11) | (b[at + 4] << 3) | (b[at + 5] >> 5);
    if (len < 7 || at + len > b.length) break;
    at += len; n++;
  }
  return n;
}

const PAGE = (rate) => `<!DOCTYPE html><html><body><script>
try { localStorage.setItem('chatgpt-read-aloud-controls:debug', '1'); } catch (e) {}
const logs = [];
let sawStopped = null;
const note = (s) => { logs.push(s); if (/live analysis stopped/.test(s) && sawStopped) sawStopped(); };
const origLog = console.log.bind(console), origWarn = console.warn.bind(console);
console.log = (...a) => { note('log ' + a.map((x) => typeof x === 'object' ? JSON.stringify(x) : String(x)).join(' ')); origLog(...a); };
console.warn = (...a) => { note('warn ' + a.join(' ')); origWarn(...a); };
window.__laneLogs = logs;
</script><script src="/interceptor.js"></script><script>
const posts = [];
let sawFinal = null;
let partialsBeforeCompleted = null;
addEventListener('message', (e) => {
  if (!e.data || e.data.source !== 'chatgpt-read-aloud-controls') return;
  if (e.data.type === 'PAUSES' || e.data.type === 'PAUSES_PARTIAL')
    posts.push({ type: e.data.type, to: e.data.to ?? null, pauses: e.data.pauses });
  if (e.data.type === 'SYNTHESIZE_REQUEST_COMPLETED' && partialsBeforeCompleted === null)
    partialsBeforeCompleted = posts.filter((p) => p.type === 'PAUSES_PARTIAL').length;
  if (e.data.type === 'PAUSES' && sawFinal) sawFinal();
});
(async () => {
  const out = { posts, logs: window.__laneLogs, supported: null, mseAac: null, error: null, partialsBeforeCompleted: null };
  try {
    out.mseAac = typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported('audio/aac');
    out.supported = (await AudioDecoder.isConfigSupported({ codec: 'mp4a.40.2', sampleRate: ${rate}, numberOfChannels: 1 })).supported;
    await fetch('/backend-api/synthesize?message_id=m1&format=aac'); // patched by the interceptor
    // Wait until BOTH the authoritative PAUSES has arrived and the analysis has
    // logged its stop (so the stop reason is settled — race-free), each capped.
    await Promise.all([
      new Promise((r) => { sawFinal = r; setTimeout(r, 8000); }),
      new Promise((r) => { sawStopped = r; setTimeout(r, 8000); }),
    ]);
    await new Promise((r) => setTimeout(r, 500)); // grace for a trailing drained partial
  } catch (err) { out.error = String(err && err.stack || err); }
  out.partialsBeforeCompleted = partialsBeforeCompleted;
  await fetch('/results', { method: 'POST', body: JSON.stringify(out) });
})();
</script></body></html>`;

function serve(getFixture, onResults) {
  const interceptor = readFileSync(INTERCEPTOR);
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(PAGE(getFixture().rate));
    } else if (url.pathname === '/interceptor.js') {
      res.writeHead(200, { 'content-type': 'text/javascript' });
      res.end(interceptor);
    } else if (url.pathname === '/backend-api/synthesize') {
      // Stream the fixture in chunks with small gaps, as a network would. Fast
      // by default; a paced run spreads it so the download ~1.5× outruns real time.
      const f = getFixture();
      res.writeHead(200, { 'content-type': 'audio/aac', 'content-length': String(f.bytes.length) });
      const bytes = f.bytes;
      const size = f.chunkSize ?? 3072;
      const delay = f.chunkDelayMs ?? 8;
      let at = 0;
      const pump = () => {
        if (at >= bytes.length) return res.end();
        res.write(bytes.subarray(at, at + size));
        at += size;
        setTimeout(pump, delay);
      };
      pump();
    } else if (url.pathname === '/results' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => { res.writeHead(200); res.end('ok'); onResults(JSON.parse(body)); });
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  return server;
}

function listenFree(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

async function runFixture(fixture) {
  const bytes = readFileSync(join(FIXTURE_DIR, `${fixture.file ?? fixture.name}.aac`));
  const framesIn = countFrames(bytes);
  const current = { ...fixture, bytes };
  if (fixture.pace) {
    // Spread the download over ~ audioDuration / pace seconds, in 24 chunks.
    const audioSeconds = (framesIn * 1024) / fixture.rate;
    const chunks = 24;
    current.chunkSize = Math.ceil(bytes.length / chunks);
    current.chunkDelayMs = Math.max(1, Math.round(((audioSeconds / fixture.pace) * 1000) / chunks));
  }
  let resolveResults;
  const results = new Promise((r) => (resolveResults = r));
  const server = serve(() => current, (r) => resolveResults(r));
  const port = await listenFree(server);

  const userDataDir = join(tmpdir(), `ra-lane-${process.pid}-${fixture.name}`);
  const chrome = spawn(
    CHROME,
    [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      // No sound, and no sound card needed (a CI runner has none)
      '--mute-audio', '--disable-audio-output',
      '--autoplay-policy=no-user-gesture-required', `--user-data-dir=${userDataDir}`,
      `http://127.0.0.1:${port}/`,
    ],
    { stdio: 'ignore' },
  );
  const myPid = chrome.pid;

  let out;
  try {
    out = await Promise.race([
      results,
      new Promise((_, rej) => setTimeout(() => rej(new Error('timed out waiting for the page')), 30000)),
    ]);
  } finally {
    try { process.kill(myPid); } catch { /* already gone */ }
    server.close();
    await new Promise((r) => setTimeout(r, 400)); // let Chrome release its profile dir
    try { rmSync(userDataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch { /* leftover temp dir is harmless */ }
  }
  return { framesIn, bytes, out };
}

// The interceptor's own per-clip debug line (the owner's live metric), parsed
// back out of the captured console logs.
function parseStats(logs) {
  const line = (logs ?? []).find((l) => l.includes('live analysis stats'));
  if (!line) return null;
  try {
    return JSON.parse(line.slice(line.indexOf('{')));
  } catch {
    return null;
  }
}

// The reason the analysis stopped, read from its own stop log (settled before
// the page reports, so it is race-free — not inferred from the stats snapshot).
function parseStopReason(logs) {
  const line = (logs ?? []).find((l) => l.includes('live analysis stopped'));
  if (!line) return null;
  try {
    return JSON.parse(line.slice(line.indexOf('{'))).reason ?? null;
  } catch {
    return null;
  }
}

function assess({ name, rate, framesIn, pace, out }) {
  const problems = [];
  if (out.error) problems.push(`page error: ${out.error}`);
  if (out.mseAac !== true) problems.push('MediaSource does not support audio/aac in this browser');
  if (out.supported !== true) problems.push('AudioDecoder reports the config unsupported');

  const partials = out.posts.filter((p) => p.type === 'PAUSES_PARTIAL');
  const finalMsg = out.posts.find((p) => p.type === 'PAUSES');
  const partialEnds = partials.flatMap((p) => p.pauses).map(([, e]) => e);
  const finalEnds = (finalMsg?.pauses ?? []).map(([, e]) => e);
  const stats = parseStats(out.logs);
  const stopReason = parseStopReason(out.logs);

  if (partials.length === 0) problems.push('no PAUSES_PARTIAL posted');
  // No canary stop, and frames not lost mid-stream: the analysis ran to a clean
  // completion over ~the whole clip (the interceptor's own numbers).
  if (stopReason !== 'download complete') problems.push(`analysis stopped early: ${stopReason}`);
  if (!stats) problems.push('no live-analysis stats line captured');
  // Coverage = last posted `to` ÷ duration, over everything posted. (The stats
  // line's own figure is a snapshot taken with the final PAUSES, which on a very
  // fast download arrives before the analysis has drained its last frames.) It
  // lags the true analysed extent by up to the ~0.5 s post interval, so this is
  // a loose floor beside the clean `download complete` stop above.
  const lastTo = partials.reduce((max, p) => Math.max(max, p.to ?? 0), 0);
  const coverage = stats?.durationSeconds ? lastTo / stats.durationSeconds : null;
  if (stats && !(coverage >= 0.9)) problems.push(`coverage ${coverage} < 0.9 (frames lost)`);
  // Paced run: several partials must be posted before the clip finishes.
  if (pace && !(out.partialsBeforeCompleted >= 2)) {
    problems.push(`only ${out.partialsBeforeCompleted} partial(s) before COMPLETED (want >= 2)`);
  }

  // Streaming ↔ whole-clip: every final pause end has a partial end within 30 ms,
  // and the other way round. Over everything posted, like the coverage above: the
  // stats line's own ratios are null when the whole-clip decode of a very fast
  // download ends before the analysis has posted anything (CI, 2026-12-30).
  if (finalEnds.length === 0) problems.push('the final PAUSES holds no pauses');
  for (const pe of partialEnds) {
    if (!finalEnds.some((fe) => Math.abs(pe - fe) <= WITHIN)) problems.push(`partial pause end ${pe.toFixed(3)} not matched by a final one within 30 ms`);
  }
  for (const fe of finalEnds) {
    if (!partialEnds.some((pe) => Math.abs(pe - fe) <= WITHIN)) problems.push(`final pause end ${fe.toFixed(3)} not matched by a partial within 30 ms`);
  }
  // Against the known WAV silences. The decoded AAC is shifted by a constant
  // encoder priming (not a variable decode latency), so we measure the median
  // offset, require it to be ~the expected 2112-sample priming (within one
  // ~10 ms window), and require every end to line up once it is removed. The
  // player never compensates this — it only matters for comparing to the WAV.
  const offsets = SILENCE_ENDS.map((s) => {
    const near = partialEnds.reduce((best, pe) => (best === null || Math.abs(pe - s) < Math.abs(best - s) ? pe : best), null);
    return near === null ? null : near - s;
  }).filter((o) => o !== null);
  const medianOffset = offsets.length ? offsets.slice().sort((a, b) => a - b)[Math.floor(offsets.length / 2)] : 0;
  const expectedPrimingMs = (PRIMING_SAMPLES / rate) * 1000;
  const window10ms = 12; // one ~10 ms window, plus a little slack
  if (Math.abs(medianOffset * 1000 - expectedPrimingMs) > window10ms) {
    problems.push(`priming offset ${(medianOffset * 1000).toFixed(1)} ms not ~${expectedPrimingMs.toFixed(1)} ms (2112 samples)`);
  }
  for (const s of SILENCE_ENDS) {
    if (!partialEnds.some((pe) => Math.abs(pe - medianOffset - s) <= WITHIN)) {
      problems.push(`known silence end ${s}s not matched by a partial (priming-removed) within 30 ms`);
    }
  }

  return {
    name, rate, framesIn, paced: !!pace,
    partials: partials.length,
    partialsBeforeCompleted: out.partialsBeforeCompleted,
    partialPauseEnds: partialEnds.map((e) => +e.toFixed(3)),
    finalPauseEnds: finalEnds.map((e) => +e.toFixed(3)),
    knownSilenceEnds: SILENCE_ENDS,
    primingOffsetMs: +(medianOffset * 1000).toFixed(1),
    expectedPrimingMs: +expectedPrimingMs.toFixed(1),
    stopReason,
    coverage,
    recallOnEnds: stats?.recallOnEnds ?? null,
    precisionOnEnds: stats?.precisionOnEnds ?? null,
    realtimeRatio: stats?.realtimeRatio ?? null,
    mseAac: out.mseAac,
    configSupported: out.supported,
    problems,
  };
}

async function main() {
  if (!existsSync(INTERCEPTOR)) throw new Error('dist/interceptor.js missing — run `pnpm build` first');
  if (!existsSync(CHROME)) throw new Error(`Google Chrome not found at ${CHROME}`);
  ensureFixtures();
  let failed = false;
  for (const fixture of FIXTURES) {
    // One retry absorbs a transient Chrome cold-start hiccup; a real problem
    // fails both attempts, so this never masks a genuine failure.
    let report = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const { framesIn, bytes, out } = await runFixture(fixture);
      report = assess({ ...fixture, framesIn, bytes, out });
      if (!report.problems.length) break;
    }
    console.log(JSON.stringify(report, null, 2));
    if (report.problems.length) failed = true;
  }
  console.log(failed ? '\nLANE: FAIL' : '\nLANE: PASS');
  process.exit(failed ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
