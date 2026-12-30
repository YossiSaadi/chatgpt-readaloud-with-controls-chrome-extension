interface AudioPlayerState {
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  volume: number;
  audioUrl: string | null;
  hasError: boolean;
  errorMessage: string;
  isLoading: boolean;
  playbackRate: number;
  isMuted: boolean;
}

interface SynthesizeMessage {
  source: string;
  type:
    | 'SYNTHESIZE_REQUEST_INTERCEPTED'
    | 'SYNTHESIZE_REQUEST_STREAMING'
    | 'SYNTHESIZE_REQUEST_COMPLETED'
    | 'REPLAY_UNAVAILABLE'
    | 'SYNTHESIZE_REQUEST_FAILED'
    | 'PAUSES'
    | 'PAUSES_PARTIAL';
  requestId: string;
  statusCode?: number;
  error?: string;
  aborted?: boolean;
  // FAILED: why, as one of the interceptor's fixed codes ('error', 'offline',
  // 'rate-limited', 'empty'). Only ever compared against those codes: the
  // sentence shown is always the player's own.
  reason?: unknown;
  // FAILED: the download broke off, but audio that already arrived is still
  // playing from the element (RT-96)
  buffered?: unknown;
  // FAILED: what the interceptor's console line says (stage, status, cause,
  // seconds, bytes), for "Copy details". Checked field by field: only known
  // codes and plain numbers are used (see detailsLine).
  details?: unknown;
  // INTERCEPTED: the request is for the message just clicked in
  fromClick?: boolean;
  // INTERCEPTED: the interceptor starts this clip at the place the player
  // gave it (resume after a failure)
  resumed?: unknown;
  // PAUSES / PAUSES_PARTIAL: silent stretches in the clip, [start, end] in
  // seconds. PAUSES_PARTIAL carries only the pauses closed since the last post.
  pauses?: unknown;
  // PAUSES_PARTIAL: analysed audio time so far (seconds); only ever advances
  to?: number;
}

// Set to true for verbose console diagnostics during development; the
// published build stays quiet (errors still surface via console.error)
// Turn on from the page console: localStorage['chatgpt-read-aloud-controls:debug'] = '1'
const DEBUG = (() => {
  try {
    return localStorage.getItem('chatgpt-read-aloud-controls:debug') === '1';
  } catch {
    return false;
  }
})();
function debugLog(...args: unknown[]): void {
  if (DEBUG) console.log(...args);
}
// Self-diagnosis when ChatGPT changes something we rely on (local console
// only; nothing is sent anywhere)
function warn(reason: string): void {
  console.warn(`[ChatGPT Read Aloud Controls] ${reason}`);
}

// For the console lines a user may be asked to copy into a report
function versionTag(): string {
  try {
    return ` v${chrome.runtime.getManifest().version}`;
  } catch {
    return ''; // extension context invalidated (e.g. after an update)
  }
}

// The browser's name and version, for the same lines: " browser=Chrome/131".
// From the browser itself (never the page), and still cut down to a plain
// name and a dotted number. Nothing else about the device.
function browserTag(): string {
  try {
    const plain = (name: string): string => name.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
    const dotted = (version: string): string => (/^\d{1,6}(\.\d{1,6}){0,3}$/.test(version) ? `/${version}` : '');
    const brands = (navigator as { userAgentData?: { brands?: { brand?: unknown; version?: unknown }[] } }).userAgentData?.brands;
    if (Array.isArray(brands)) {
      const named = brands.filter((entry) => typeof entry?.brand === 'string' && plain(entry.brand as string));
      // The browser's own brand, not the engine's, and not the made-up one
      // Chromium adds ("Not_A Brand")
      const real = named.filter((entry) => !/not.{0,3}a.{0,3}brand/i.test(entry.brand as string));
      const brand = real.find((entry) => !/^chromium$/i.test(entry.brand as string)) ?? real[0];
      if (brand) return ` browser=${plain(brand.brand as string)}${dotted(String(brand.version ?? ''))}`;
    }
    const agent = navigator.userAgent;
    const match = /\b(Edg|OPR)\/([\d.]+)/.exec(agent) ?? /\b(Chrome|Firefox)\/([\d.]+)/.exec(agent);
    return match ? ` browser=${match[1]}${dotted(match[2])}` : '';
  } catch {
    return '';
  }
}

// The line "Copy details" copies: what the interceptor's console line says
// about a failed read-aloud, plus the version and the browser. `details` came
// in a page message, which a page script can forge, so nothing of it is used
// as it is: the stage and the cause must be codes from the lists below, and
// the rest must be plain numbers in range. It can therefore never carry an
// id, a URL, text from the chat or a title. An unknown stage means the
// message is not the interceptor's: then only `own` (the player's own fixed
// words) is used.
const DETAIL_STAGES = ['request', 'response', 'download', 'replay', 'playback'];
const DETAIL_CAUSES = [
  ...['offline', 'http', 'no-body', 'not-audio', 'empty', 'error'],
  // (error class names, as src/interceptor.ts errorName gives them)
  ...['Error', 'TypeError', 'RangeError', 'AbortError', 'TimeoutError', 'NetworkError', 'InvalidStateError'],
  ...['NotSupportedError', 'QuotaExceededError', 'NotAllowedError', 'SecurityError', 'DataError', 'EncodingError'],
];
function detailsLine(details: unknown, own: { stage: string; cause: string }): string {
  const given = (typeof details === 'object' && details !== null ? details : {}) as Record<string, unknown>;
  const known = DETAIL_STAGES.includes(given.stage as string);
  const parts = [`stage=${known ? (given.stage as string) : own.stage}`];
  if (known) {
    const { status, cause, seconds, bytes } = given;
    if (typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599) parts.push(`status=${status}`);
    parts.push(`cause=${DETAIL_CAUSES.includes(cause as string) ? (cause as string) : 'other'}`);
    if (typeof seconds === 'number' && seconds >= 0 && seconds < 1e7) parts.push(`after=${seconds.toFixed(1)}s`);
    if (typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes >= 0) parts.push(`bytes=${bytes}`);
  } else {
    parts.push(`cause=${own.cause}`);
  }
  return `[ChatGPT Read Aloud Controls] read-aloud failed: ${parts.join(' ')}${versionTag()}${browserTag()}`;
}

// The number in a request id ("ra-12"): the interceptor counts up from 1
function requestNumber(requestId: string): number {
  const match = /^ra-(\d{1,9})$/.exec(requestId);
  return match ? Number(match[1]) : NaN;
}

// Seconds of audio buffered ahead of the playhead; 0 when the playhead is
// outside everything buffered (so nothing can play from there)
function bufferedAhead(audio: HTMLAudioElement): number {
  try {
    const ranges = audio.buffered;
    const at = audio.currentTime;
    for (let i = 0; i < ranges.length; i++) {
      // (a range may begin a few milliseconds after zero)
      if (ranges.start(i) - 0.1 <= at && at <= ranges.end(i)) return ranges.end(i) - at;
    }
  } catch {
    // no buffered info available
  }
  return 0;
}

// A clip whose download broke off: how much of it arrived, in seconds. The
// interceptor says so on the element, because a long clip is buffered only in
// part and the rest is put back as the playhead gets there (RT-129).
function arrivedEnd(audio: HTMLAudioElement): number {
  const arrived = Number(audio.dataset.arrived);
  return Number.isFinite(arrived) && arrived > 0 ? arrived : bufferedEnd(audio);
}

// Where the buffered audio ends; it moves on while audio is still arriving
function bufferedEnd(audio: HTMLAudioElement): number {
  try {
    const ranges = audio.buffered;
    return ranges.length ? ranges.end(ranges.length - 1) : 0;
  } catch {
    return 0;
  }
}

// The interceptor marks a clip that is still downloading while it plays
function isStreaming(audio: HTMLAudioElement): boolean {
  return audio.dataset.streaming === 'true';
}

function isMacPlatform(): boolean {
  return typeof navigator !== 'undefined' && /Mac/.test(navigator.platform);
}

// Whether a BCP-47 tag is a right-to-left language (its primary subtag). Keyed
// to the tag of the strings actually shown, so the player's direction matches
// them (RT-92/#7). Covers the RTL locales we ship (ar, fa, he) and the other
// common RTL primary subtags.
function isRtlLang(tag: string): boolean {
  return /^(ar|fa|he|ur|ps|dv|yi|ckb|sd|ug)\b/i.test(tag);
}

// Whether a node is (or sits inside) an editable element, e.g. the composer.
// Used to keep the Alt/Option preview out of the way while the user types.
function isEditableTarget(node: EventTarget | null): boolean {
  const el = node as HTMLElement | null;
  return !!(
    el?.isContentEditable ||
    el?.matches?.('input, textarea, select, [contenteditable]:not([contenteditable="false"])') ||
    el?.closest?.('[contenteditable]:not([contenteditable="false"])')
  );
}

// Circumference of the play button's progress ring (r = 20)
const RING_LENGTH = 2 * Math.PI * 20;
// Idle this long (no pointer over it, no keyboard focus in it) and the
// player folds to its mini form
const COLLAPSE_AFTER_MS = 1500;

// Skips land at the start of a phrase (the end of a pause) within this many
// seconds of the 10-second mark, so they never cut in mid-word
const SNAP_WINDOW_S = 3;
// Start a moment before the voice resumes, so the first sound isn't clipped
const PHRASE_LEAD_IN_S = 0.05;

// ---- Sentence stepping (media prev/next, Shift+arrows on the slider) ----
// When stepping forward, ignore a sentence this close to the current position
// (we are effectively already in it), so "next" always moves on
const SENTENCE_STEP_EPSILON_S = 0.25;
// A second media/Shift Previous within this long of the previous one (wall
// clock) goes to the sentence before, like a media player's double-press;
// otherwise Previous restarts the current sentence
const PREVIOUS_SENTENCE_WINDOW_MS = 1500;

// ---- Auto-scroll (part of Follow along) ----
// Keep the spoken sentence inside the middle band of the scroll viewport; scroll
// only when it leaves that band, to where its top sits in the upper third
const AUTOSCROLL_BAND = 0.6; // middle 60% of the usable viewport is the comfort zone
const AUTOSCROLL_TARGET = 0.32; // bring the sentence top to ~⅓ down the viewport
// A small user scroll that leaves the sentence on screen (a "nudge") suspends
// auto-scroll this long, then it quietly resumes. A scroll that takes the
// sentence off screen HOLDS indefinitely instead (owner 2026-12-07): it resumes
// only via the chip, the sentence being scrolled back into the band, or a new clip.
const AUTOSCROLL_SUSPEND_MS = 5000;
// A scroll delta smaller than this is treated as already there: no scroll call,
// no in-flight marking (stops the unreachable-target loop near the page ends)
const AUTOSCROLL_MIN_DELTA_PX = 2;
// Slack around our in-flight scroll's expected path (start → target): a scroll
// landing inside it is our own animation; one outside it is the page or the
// user moving the view during our flight, so following must hold (1.7.0 P3).
const AUTOSCROLL_OWN_TOLERANCE_PX = 8;
// Chrome 111–113 have no scrollend event; clear the in-flight flag after at most
// this (scaled by distance) so a missed scrollend can't wedge auto-scroll off
const AUTOSCROLL_SCROLLEND_FALLBACK_MS = 1200;
// While the scroll container keeps growing (a reply is streaming in), hold
// auto-scroll even if the stop-generating control can't be found (fail open)
const AUTOSCROLL_GROWTH_HOLD_MS = 1500;
const AUTOSCROLL_GROWTH_PX = 8;
// A selection holds following only while it is live — pointer down, or changed
// this recently. A selection left on the page long ago must not block forever.
const AUTOSCROLL_SELECTION_HOLD_MS = 2000;
// Back to reading when ChatGPT has removed the reply from the page (it keeps
// only the messages near the view): jump to the remembered place and search
// around it until the reply is put back.
const RETURN_HOP_MS = 400; // wait per hop; ChatGPT took ~200 ms to put a reply back (2026-12-23)
const RETURN_HOP_VIEWS = 0.8; // hop size, in screens
const RETURN_MAX_HOPS = 13; // the place itself, then up to 6 hops either side
const REPLY_SEARCH_MS = 8000; // Previous / Next: how long to look for a reply that is off the page
const RETURN_SETTLE_MS = 3000; // reply on the page: how long to keep aiming at its sentence
const RETURN_STEADY_MS = 400; // done once the sentence has stayed in place this long
const REPLY_GONE_MS = 1000; // gone this long = removed, not a quick re-render

// Phrase starts from the interceptor's pause list (numbers only; anything
// else, e.g. from a page script posting to us, is ignored)
function pausePairs(pauses: unknown): number[][] {
  if (!Array.isArray(pauses)) return [];
  return pauses
    .slice(0, 20000)
    .map((pause) => (Array.isArray(pause) ? [Number(pause[0]), Number(pause[1])] : [NaN, NaN]))
    .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start && start >= 0)
    .sort((a, b) => a[1] - b[1]);
}

function phraseStartsFrom(pauses: number[][]): number[] {
  return pauses.map(([, end]) => Math.max(0, end - PHRASE_LEAD_IN_S));
}

// The phrase start nearest to target (within the window and allowed by ok),
// or the target itself when there is none
function snapToPhrase(starts: number[], target: number, ok: (t: number) => boolean, window = SNAP_WINDOW_S): number {
  let best = target;
  let bestDistance = window;
  for (const start of starts) {
    const distance = Math.abs(start - target);
    if (distance <= bestDistance && ok(start)) {
      best = start;
      bestDistance = distance;
    }
  }
  return best;
}

// ---- Seek by text: Alt/Option+click a sentence to play from there ----
// Each sentence's start is estimated from its share of the reply's text,
// then snapped to the nearest pause in the audio, re-anchoring as it goes.
// Measured on live replies: prose and lists in English, Hebrew and Japanese
// land on the right pause; code, tables and math don't, so those replies
// get no text seeking.
const SEEK_PAUSE_MIN_S = 0.25;
// Seconds of speech per unit of text weight; outside this band the spoken
// words clearly don't match the shown text (measured 0.05-0.11)
const SEEK_RATE_MIN = 0.035;
const SEEK_RATE_MAX = 0.14;
const SENTENCE_HIGHLIGHT = 'chatgpt-ra-sentence';
// While Alt/Option is held: the sentence an Alt+click would play
const PREVIEW_HIGHLIGHT = 'chatgpt-ra-preview';
// Same attributes the interceptor reads (src/interceptor.ts). In priority
// order: whichever a reply carries is the anchor used to re-find it after
// ChatGPT remounts the node (RT-73).
const MESSAGE_ID_ATTRS = ['data-chatgpt-selection-message-id', 'data-dil-message-id', 'data-message-id'] as const;
const MESSAGE_ID_SELECTOR = MESSAGE_ID_ATTRS.map((attr) => `[${attr}]`).join(',');
// (the second is ChatGPT's layout as seen live 2026-12-30)
const USER_MESSAGE_SELECTOR = '[data-message-author-role="user"], [data-user-message-bubble]';
// How far up from a Read aloud button the message id is searched (must match
// src/interceptor.ts)
const MESSAGE_ID_SEARCH_DEPTH = 4;
const UNSPOKEN = '.katex-mathml, button, svg, .sr-only, [aria-hidden="true"]';

// ChatGPT's Stop control, layer 1: the stable, language-independent markup it
// has long used for the stop-generation button. Matched exactly.
const STOP_CONTROL_SELECTOR =
  '[data-testid="stop-button"], button[aria-label="Stop generating"], button[aria-label="Stop streaming"]';
// Layer 2 (the 2026-12 layout): the control loses its data-testid and becomes a
// plain composer button whose aria-label is just "Stop" (localized). These are
// compared trimmed and case-insensitively, and only against buttons inside the
// composer, so a bare "Stop" can never match a stray page button.
const COMPOSER_STOP_LABELS = new Set(['stop', 'stop generating', 'stop streaming']);

// The message-id attribute and value a reply holder carries, used to re-find
// that reply after ChatGPT remounts the node (RT-73)
interface MessageId {
  attr: string;
  value: string;
}

function messageIdOf(holder: Element | null): MessageId | null {
  if (!holder) return null;
  for (const attr of MESSAGE_ID_ATTRS) {
    const value = holder.getAttribute(attr);
    if (value) return { attr, value };
  }
  return null;
}

// Whether an element sits in a part of the page that is not shown at all
// (display:none on it or around it). ChatGPT keeps recently opened chats in the
// page this way, so "still in the page" does not mean "in the open chat"
// (RT-161). Only display:none counts: scrolled away, folded or transparent is
// still shown. Must match src/interceptor.ts
function inHiddenPart(element: Element): boolean {
  if (element.checkVisibility?.()) return false; // the common case, and cheap
  for (let node: Element | null = element; node; node = node.parentElement) {
    if (getComputedStyle(node).display === 'none') return true;
  }
  return false;
}

// The first match that is in the open chat, not in one kept hidden
function queryShown(selector: string): Element | null {
  for (const element of document.querySelectorAll(selector)) {
    if (!inHiddenPart(element)) return element;
  }
  return null;
}

// The connected reply holder with this message id, or null. The attribute name
// comes from the fixed allowlist above, so it is safe in the selector; the
// value is matched by comparison (it may contain any character).
function findReplyById(id: MessageId): Element | null {
  for (const el of document.querySelectorAll(`[${id.attr}]`)) {
    if (el.getAttribute(id.attr) === id.value) return el;
  }
  return null;
}

// Rough speaking time of a piece of text (ideographs take ~3x a letter).
// Digits use \p{Nd} so non-ASCII numerals (Arabic-Indic, Devanagari\u2026) weigh
// the same as ASCII ones (RT-91).
function speechWeight(text: string): number {
  let weight = 0;
  for (const char of text) {
    if (/\s/.test(char)) weight += 0.3;
    else if (/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(char)) weight += 3;
    else if (/\p{Nd}/u.test(char)) weight += 2;
    else if (/\p{L}/u.test(char)) weight += 1;
    else weight += 0.2;
  }
  return weight;
}

// URLs anywhere in a reply (http(s)://\u2026, www.\u2026 or a bare host.tld/\u2026). They are
// spoken quite unlike how they read, like runs of digits.
const URL_PATTERN = /(?:https?:\/\/|www\.)\S+|\b[\w-]+(?:\.[\w-]+)+\/\S*/gi;

// The share of a reply's spoken weight that comes from digits or URLs (RT-91).
// This is the one category the live experiment found does not line up with the
// audio; the code/table/math exclusion is separate. buildSeekMap refuses a
// reply whose share is over SEEK_SYMBOLIC_MAX and logs the measured share
// (PR 5 leftover C5).
function textSeekShare(text: string): number {
  const total = speechWeight(text);
  if (total <= 0) return 0;
  let digit = 0;
  for (const char of text) if (/\p{Nd}/u.test(char)) digit += 2;
  let url = 0;
  for (const match of text.matchAll(URL_PATTERN)) url += speechWeight(match[0]);
  return (digit + url) / total;
}

interface TextSpan {
  node: Text;
  start: number; // offset of the node's text within the joined text
}

interface Sentence {
  start: number; // character offsets in the joined text
  end: number;
  time: number; // when it starts in the audio, in seconds
  // Streaming only: `decided` is false until the boundary is frozen (the
  // playhead has passed it and it is confident) — the HIGHLIGHT and auto-scroll
  // never cross an undecided boundary (I1/I2/I4). `analysed` is false until the
  // boundary has a solved time inside the analysed audio — Alt+click, the hover
  // preview and Next act on an analysed boundary even before the playhead
  // reaches it (design item 1). A finished clip leaves both undefined, which is
  // treated as true.
  decided?: boolean;
  analysed?: boolean;
}

interface SeekMap {
  root: Element;
  spans: TextSpan[];
  sentences: Sentence[];
  messageId: MessageId; // anchors the map across ChatGPT re-renders (RT-73)
}

// How often the alignment chose a real pause at an interior boundary is only
// logged, never used to refuse a map (RT-91): the DP almost always picks some
// pause, so the ratio rejects none of the genuinely bad replies and would only
// drop accurate maps for short-gap voices. The real guard is text-side
// (textSeekRefused): the one category the live experiment showed does not align
// is number/URL-heavy text (project-text-seek-experiment-2026-12-06: only 13%
// of its boundaries fell within 0.5 s of a pause and 38% within 1 s, against
// 86-89% for prose and lists). So refuse a reply whose spoken content is more
// than this share digits-plus-URLs; ordinary prose with the odd year or figure
// stays far below it.
const SEEK_SYMBOLIC_MAX = 0.3;
// A remounted reply's text can be seen mid-render. Retry while it settles: the
// first SEEK_REBUILD_QUICK attempts run every poll (~1 s), then about once a
// second up to SEEK_REBUILD_RETRIES in all (~10 s), before building the map
// from whatever text is there (RT-73/#6, PR 5 leftover C3).
const SEEK_REBUILD_QUICK = 10;
const SEEK_REBUILD_RETRIES = 20;
// After the audio loads, how long the Follow button stays "loading" waiting for
// PAUSES before falling back to "unavailable" (RT-84)
const PAUSES_WAIT_MS = 3000;

// The reply's visible text as one string (blocks separated by newlines),
// with where each text node sits in it. Reads the DOM, never changes it.
function readReplyText(root: Element): { text: string; spans: TextSpan[] } {
  const spans: TextSpan[] = [];
  let text = '';
  let lastBlock: Element | null = null;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const parent = node.parentElement;
    if (!parent || parent.closest(UNSPOKEN) || !node.data.trim()) continue;
    const block = parent.closest('p, li, h1, h2, h3, h4, h5, h6, blockquote, pre, td, th');
    if (text && block !== lastBlock) text += '\n';
    lastBlock = block;
    spans.push({ node, start: text.length });
    text += node.data;
  }
  return { text, spans };
}

// A Title-case honorific whose trailing period is not a sentence end, at the end
// of a segment and standing on its own (not preceded by a letter, digit or dot).
// Intl.Segmenter already keeps "e.g.", "i.e.", "vs.", "etc." and decimals/versions
// with their own clause and splits at the real boundary, so those need no help —
// the one case it gets wrong is a title before a name ("Mr. Smith", "Dr. Lee").
// Case-sensitive and left-bounded so "300 ms.", "March 1st." and a lower-case
// "mr." never match; "Jr."/"Sr." are left out because they usually end a sentence
// ("King Jr. He left.") (RT-78).
const TITLE_ABBREVIATION = /(?<![\p{L}\p{N}.])(Mr|Mrs|Ms|Dr|Prof|St|Mt|Messrs|Capt|Gen|Lt|Col|Sgt|Rev|Hon)\.$/u;

// Whether the boundary between two adjacent segments is a false split that
// should be re-joined. Conservative: only the clear title-abbreviation case (RT-78).
function mergeSentenceBoundary(left: string): boolean {
  return TITLE_ABBREVIATION.test(left.replace(/\s+$/u, ''));
}

// Split one block into sentence pieces: Intl.Segmenter does the language-aware
// work, then a conservative post-merge re-joins the few clear false boundaries
// it leaves (RT-78). Returns each piece's segment and its index within `block`;
// because the segmenter covers the block with no gaps, concatenating adjacent
// segments keeps every offset exact.
function segmentSentences(
  block: string,
  segmenter: Intl.Segmenter,
): { segment: string; index: number }[] {
  const pieces: { segment: string; index: number }[] = [];
  for (const { segment, index } of segmenter.segment(block)) {
    const prev = pieces[pieces.length - 1];
    if (prev && mergeSentenceBoundary(prev.segment)) prev.segment += segment;
    else pieces.push({ segment, index });
  }
  return pieces;
}

// A sentence boundary's candidate time: a real pause (length > 0, its gap in
// seconds) or the text-proportional estimate (length 0).
interface PauseOption {
  time: number;
  length: number; // 0 when unmatched (the estimate)
}

// Split a reply's text into sentence pieces (character offsets in the joined
// text). Pure and cached per text: the streaming aligner re-runs on every
// partial, and re-segmenting is the expensive part (Intl.Segmenter), so a
// one-entry memo keyed by the exact text keeps repeated passes cheap (design A).
let splitSentencesCache: { text: string; parts: { start: number; end: number }[] } | null = null;
function splitSentences(text: string): { start: number; end: number }[] {
  if (splitSentencesCache && splitSentencesCache.text === text) return splitSentencesCache.parts;
  const parts: { start: number; end: number }[] = [];
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'sentence' });
  let offset = 0;
  for (const paragraph of text.split('\n')) {
    for (const { segment, index } of segmentSentences(paragraph, segmenter)) {
      if (segment.trim()) parts.push({ start: offset + index, end: offset + index + segment.length });
    }
    offset += paragraph.length + 1;
  }
  splitSentencesCache = { text, parts };
  return parts;
}

// The best path of boundary times, matched to pauses all at once (not greedily,
// so no sentence can take another's pause): pauses near the text-proportional
// estimate, keeping the pace between consecutive matches consistent with the
// text between them, and preferring longer (sentence-like) pauses. A boundary
// with no fitting pause keeps its estimate.
//
// `before` is the cumulative text weight before each boundary. Boundary 0 is
// pinned at `anchorTime` (0 for the whole-clip final path; the last frozen
// boundary's time when the streaming aligner reruns a tail). Estimates and the
// reach window are measured from that anchor, so a tail rerun lines up with the
// frozen head. `analysedTo` bars matching a pause past the analysed audio
// (Infinity for the final path). Returns the chosen option per boundary and the
// resulting clamped times, or null if no path exists.
function alignDetailed(
  before: number[],
  usable: number[][],
  rate: number,
  duration: number,
  anchorTime = 0,
  analysedTo = Infinity,
): { times: number[]; chosen: PauseOption[]; cost: number; usable: number[][] } | null {
  // Pause ends, ascending (pausePairs sorts by end), for a binary search. Only
  // pauses within the analysed audio can be matched while streaming (I3).
  const inWindow = usable.filter(([, end]) => end <= analysedTo);
  const ends = inWindow.map(([, end]) => end);
  const base = before[0];

  const options: PauseOption[][] = before.map((weight, i) => {
    const estimate = anchorTime + (weight - base) * rate;
    if (i === 0) return [{ time: anchorTime, length: 0 }];
    const reach = Math.max(2.5, 0.15 * (estimate - anchorTime));
    // The nearest 30 pauses within reach, so long replies stay quick. Binary
    // search for where the estimate sits, then walk outward taking the nearest
    // pauses first, instead of scanning and sorting every pause per sentence
    // (RT-91).
    let lo = 0;
    let hi = ends.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (ends[mid] < estimate) lo = mid + 1;
      else hi = mid;
    }
    const near: PauseOption[] = [];
    let left = lo - 1;
    let right = lo;
    while (near.length < 30 && (left >= 0 || right < ends.length)) {
      const distLeft = left >= 0 ? estimate - ends[left] : Infinity;
      const distRight = right < ends.length ? ends[right] - estimate : Infinity;
      if (Math.min(distLeft, distRight) > reach) break;
      const take = distLeft <= distRight ? left-- : right++;
      const [start, end] = inWindow[take];
      near.push({ time: end, length: end - start });
    }
    near.sort((a, b) => a.time - b.time);
    return [{ time: estimate, length: 0 }, ...near];
  });
  // cost[i][k]: best total cost with sentence i starting at options[i][k]
  const cost = options.map((list) => list.map(() => Infinity));
  const from = options.map((list) => list.map(() => -1));
  cost[0][0] = 0;
  for (let i = 1; i < options.length; i++) {
    const expected = (before[i] - before[i - 1]) * rate;
    options[i].forEach((option, k) => {
      options[i - 1].forEach((previous, kk) => {
        if (cost[i - 1][kk] === Infinity || option.time <= previous.time + 0.3) return;
        const pace = (Math.abs(option.time - previous.time - expected) / Math.max(1, expected)) * 2;
        const fit = option.length ? -0.5 * Math.min(1, option.length) : 1.2;
        const total = cost[i - 1][kk] + pace + fit;
        if (total < cost[i][k]) {
          cost[i][k] = total;
          from[i][k] = kk;
        }
      });
    });
  }
  let k = cost[cost.length - 1].reduce((bestK, value, kk, list) => (value < list[bestK] ? kk : bestK), 0);
  if (cost[cost.length - 1][k] === Infinity) return null;
  const pathCost = cost[cost.length - 1][k];
  const chosen: PauseOption[] = new Array(options.length);
  for (let i = options.length - 1; i >= 0; i--) {
    chosen[i] = options[i][k];
    k = from[i][k];
  }
  const times = chosen.map((option) => {
    // Matched: just before the voice resumes. Never at the very end (that would
    // end the clip and close the player).
    const time = option.length ? option.time - PHRASE_LEAD_IN_S : option.time;
    return Math.max(0, Math.min(time, duration - 0.5));
  });
  return { times, chosen, cost: pathCost, usable: inWindow };
}

// The pure DP core (design A): boundary times for the given sentence weights,
// pauses and speaking rate. The final (whole-clip) path passes no anchor and no
// analysed-audio bound, so it is byte-identical to the pre-refactor aligner.
function align(
  weights: number[],
  pauses: number[][],
  opts: { rate: number; duration: number; anchorTime?: number; analysedTo?: number },
): number[] | null {
  const before: number[] = []; // text weight before each sentence
  weights.reduce((sum, weight) => (before.push(sum), sum + weight), 0);
  const usable = pauses.filter(([start, end]) => end - start >= SEEK_PAUSE_MIN_S);
  const result = alignDetailed(before, usable, opts.rate, opts.duration, opts.anchorTime ?? 0, opts.analysedTo ?? Infinity);
  if (!result) return null;
  // The finished whole-clip path logs how many interior boundaries landed on a
  // real pause (RT-91): a diagnostic, never a reason to refuse. (Only for that
  // path, so the incremental streaming solves don't spam it.)
  if (opts.anchorTime === undefined && opts.analysedTo === undefined) {
    const interior = weights.length - 1;
    const matched = result.chosen.reduce((n, option, i) => n + (i > 0 && option.length > 0 ? 1 : 0), 0);
    debugLog('[ChatGPT Read Aloud Controller]: alignment matched', matched, 'of', interior, 'interior boundaries');
  }
  return result.times;
}

// Sentence start times for the finished clip. Splits the text, gates the
// speaking rate, then aligns against the pauses. Measured live: every boundary
// of a two-paragraph reply landed on its 0.7-1.1 s sentence pause.
function timeSentences(text: string, duration: number, pauses: number[][]): Sentence[] | null {
  const parts = splitSentences(text);
  if (parts.length < 2) return null;
  const sentences: Sentence[] = parts.map((p) => ({ start: p.start, end: p.end, time: 0 }));
  const weights = sentences.map((s) => speechWeight(text.slice(s.start, s.end)));
  const total = weights.reduce((a, b) => a + b, 0);
  const rate = duration / total;
  if (!(rate >= SEEK_RATE_MIN && rate <= SEEK_RATE_MAX)) return null;
  const times = align(weights, pauses, { rate, duration });
  if (!times) return null;
  times.forEach((time, i) => (sentences[i].time = time));
  return sentences;
}

// ---- Follow along WHILE the clip streams (1.8.0 PR 2, behind a flag) ----
// Starting values; tuned on the replay fixtures (scripts/stream-fixtures). The
// final (completed-clip) accuracy is byte-identical to today — these govern
// only what is shown before the final PAUSES arrives.
//
// Candidate speaking rates tried while acquiring the pace (seconds per unit of
// text weight), log-spaced across the plausible band.
const STREAM_RATE_LO = 0.04;
const STREAM_RATE_HI = 0.13;
const STREAM_RATE_CANDIDATES = 14;
// A pause at least this long counts as a confident sentence break (design I4).
const STREAM_CONFIDENT_PAUSE_S = 0.45;
// A matched boundary whose time is within this fraction of its estimate is
// confident enough to advance the highlight at once (design I4).
const STREAM_PACE_ERROR_OK = 0.25;
// A low-confidence boundary waits this much more analysed audio before it may
// advance the highlight (design I4).
const STREAM_CONFIRM_AHEAD_S = 1.5;
// Acquisition accept gate (design C state 2).
const STREAM_MIN_BOUNDARIES = 3;
const STREAM_MIN_MATCH_RATIO = 0.6;
const STREAM_RATE_FAR = 0.2; // a candidate rate this fraction away is "far"
const STREAM_SCORE_MARGIN = 0.3; // the best must beat every far candidate by this
const STREAM_UNUSED_PAUSE_S = 0.5; // a pause this long left unused costs the score
// Lost gate (design C state 4): fewer than this many of the last window of
// frozen boundaries matching a pause, or a median pace error above the ceiling,
// means the stream alignment has drifted — go quiet until the final PAUSES.
const STREAM_LOST_WINDOW = 6;
const STREAM_LOST_MIN_MATCHED = 3;
const STREAM_LOST_PACE_ERROR = 0.4;
// Tracking refreshes the pace from the last few matched boundaries.
const STREAM_PACE_SAMPLE = 8;
// Cap the boundaries scored per acquisition pass (the first N), so a very long
// reply does not run an unbounded DP while hunting for the pace.
const STREAM_ACQUIRE_WINDOW = 24;
// Reconcile (design E): if the final map lands the playhead in an earlier
// sentence than the streaming map was showing, keep showing the streaming one
// until playback catches up, but no longer than this.
const RECONCILE_HOLD_MS = 8000;

// Follow along while streaming is ON by default as of 1.8.0 (owner's live pass
// passed 2026-12-09). The localStorage flag is now opt-OUT: set it to '0' to
// restore the pre-1.8.0 (1.7.0) behaviour exactly, where the streaming map, its
// highlight/scroll/stepping and the "Getting in sync" note never appear and only
// the finished-clip map does. Any other value (or no value) keeps it on.
const STREAM_FOLLOW_FLAG = 'chatgpt-read-aloud-controls:streamFollow';
function streamFollowEnabled(): boolean {
  try {
    return localStorage.getItem(STREAM_FOLLOW_FLAG) !== '0';
  } catch {
    return true;
  }
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// Aligns a reply's sentence boundaries to the clip's pauses WHILE the clip is
// still streaming, from the growing PAUSES_PARTIAL feed. Pure and incremental:
// the controller feeds it the analysed-audio frontier and all provisional
// pauses so far, and reads back per-sentence times and a `decided` flag. Once a
// boundary is decided its time is frozen (never moves until the final map, I1),
// so the highlight only ever moves forward during playback (I2) and never shows
// anything past the analysed audio (I3). Exposed on window for unit tests.
class StreamAligner {
  private readonly before: number[]; // cumulative weight before each boundary
  private readonly total: number;
  private readonly n: number;
  private readonly time: number[]; // provisional time per boundary (NaN = none)
  private readonly isMatched: boolean[]; // solved to a real pause (vs an estimate)
  private readonly pauseLen: number[]; // the matched pause's length (0 = estimate)
  private readonly locked: boolean[]; // the playhead passed it AND it was confident: frozen (I1/I4)
  private state: 'acquiring' | 'tracking' | 'lost' = 'acquiring';
  private isRefused = false;
  private pace = 0;
  private analysedTo = 0;
  private furthestPlayhead = 0; // the furthest the playhead has reached (I1)
  // Diagnostics (design E): metrics logged once per clip.
  private firstDecidedAnalysed = NaN;
  private lostCount = 0;

  constructor(weights: number[]) {
    this.n = weights.length;
    this.before = [];
    weights.reduce((sum, weight) => (this.before.push(sum), sum + weight), 0);
    this.total = this.before[this.n - 1] + weights[this.n - 1];
    this.time = new Array(this.n).fill(NaN);
    this.isMatched = new Array(this.n).fill(false);
    this.pauseLen = new Array(this.n).fill(0);
    this.locked = new Array(this.n).fill(false);
    this.time[0] = 0;
    this.locked[0] = true;
  }

  get status(): 'acquiring' | 'tracking' | 'lost' {
    return this.state;
  }
  get refused(): boolean {
    return this.isRefused;
  }

  // Feed the latest analysed-audio frontier, every usable provisional pause so
  // far ([start,end], sorted by end), and the current playhead (seconds). The
  // playhead governs freezing: a boundary the playhead has passed is locked
  // (I1); boundaries ahead of it keep being re-solved with more context until it
  // reaches them. Defaults to the frontier when the caller does not track it.
  update(pauses: number[][], analysedTo: number, playhead = analysedTo): void {
    if (this.isRefused || this.state === 'lost') return;
    if (!(analysedTo > 0) || this.n < 2) return;
    this.analysedTo = analysedTo;
    this.furthestPlayhead = Math.max(this.furthestPlayhead, playhead, 0);
    const usable = pauses.filter(([start, end]) => end - start >= SEEK_PAUSE_MIN_S && end <= analysedTo + 0.03);
    // Early refusal: if the audio heard so far already outruns the text
    // (seconds per weight over the band ceiling), the whole clip cannot align.
    if (this.total > 0 && analysedTo / this.total > SEEK_RATE_MAX) {
      this.isRefused = true;
      return;
    }
    if (this.state === 'acquiring') this.tryAcquire(usable, analysedTo);
    if (this.state === 'tracking') this.track(usable, analysedTo);
  }

  // Advance the playhead between partials (called from the 100 ms poll). Locks
  // the boundaries the playhead has now passed using the provisional times from
  // the last re-solve — no DP work, so it is cheap to call every tick (I1/I2/I4).
  advance(playhead: number): void {
    if (this.isRefused || this.state !== 'tracking') return;
    this.furthestPlayhead = Math.max(this.furthestPlayhead, playhead, 0);
    this.lockPassed(this.analysedTo);
  }

  // State 2: find a speaking rate that explains the pauses heard so far.
  private tryAcquire(usable: number[][], analysedTo: number): void {
    let best: { rate: number; score: number; matched: number; boundaries: number; pace: number } | null = null;
    const scored: { rate: number; score: number }[] = [];
    for (let c = 0; c < STREAM_RATE_CANDIDATES; c++) {
      const rate =
        STREAM_RATE_LO *
        Math.pow(STREAM_RATE_HI / STREAM_RATE_LO, c / (STREAM_RATE_CANDIDATES - 1));
      // Boundaries whose estimate falls inside the analysed audio, capped at the
      // first STREAM_ACQUIRE_WINDOW so a long reply's acquisition stays bounded.
      // (This scores the opening boundaries; it does not slide — acquisition is a
      // one-off, and tracking takes over with the full tail once a pace locks.)
      let m = 0;
      for (let i = 1; i < this.n; i++) if (this.before[i] * rate <= analysedTo) m = i;
      m = Math.min(m, STREAM_ACQUIRE_WINDOW);
      if (m < 1) {
        scored.push({ rate, score: Infinity });
        continue;
      }
      const result = alignDetailed(this.before.slice(0, m + 1), usable, rate, Infinity, 0, analysedTo);
      if (!result) {
        scored.push({ rate, score: Infinity });
        continue;
      }
      let matched = 0;
      const matchedRatios: number[] = [];
      const usedEnds = new Set<number>();
      for (let i = 1; i <= m; i++) {
        if (result.chosen[i].length > 0) {
          matched++;
          usedEnds.add(result.chosen[i].time);
          if (this.before[i] > 0) matchedRatios.push((result.chosen[i].time - PHRASE_LEAD_IN_S) / this.before[i]);
        }
      }
      let unused = 0;
      for (const [start, end] of result.usable) if (end - start >= STREAM_UNUSED_PAUSE_S && !usedEnds.has(end)) unused++;
      const score = result.cost / m + 0.5 * unused;
      scored.push({ rate, score });
      if (!best || score < best.score) best = { rate, score, matched, boundaries: m, pace: median(matchedRatios) };
    }
    if (!best || best.boundaries < STREAM_MIN_BOUNDARIES) return;
    if (best.matched / best.boundaries < STREAM_MIN_MATCH_RATIO) return;
    // The best must clearly beat every candidate whose rate is far from it.
    for (const cand of scored) {
      if (Math.abs(cand.rate - best.rate) / best.rate <= STREAM_RATE_FAR) continue;
      if (!(cand.score >= best.score + STREAM_SCORE_MARGIN)) return; // ambiguous: wait
    }
    const pace = best.pace;
    // A pace outside the band is not a refusal — just wait (the final map will
    // handle the clip). Only the up-front text gates mark Follow unavailable.
    if (!(pace >= SEEK_RATE_MIN && pace <= SEEK_RATE_MAX)) return;
    this.pace = pace;
    this.state = 'tracking';
    this.track(usable, analysedTo);
  }

  // State 3: re-solve the tail from the last locked boundary over ALL the
  // analysed pauses (global context, like the final map), then lock the
  // boundaries the playhead has now passed (I1). Re-solving the not-yet-passed
  // tail each partial — rather than freezing greedily at the frontier — lets a
  // boundary near a comma pause be disambiguated by the sentence pause that
  // only appears once more audio is analysed.
  private track(usable: number[][], analysedTo: number): void {
    // Refresh pace: median of (boundary time / weight-before) over the last few
    // locked, matched boundaries.
    const ratios: number[] = [];
    for (let i = this.n - 1; i >= 1 && ratios.length < STREAM_PACE_SAMPLE; i--) {
      if (this.locked[i] && this.isMatched[i] && this.before[i] > 0) ratios.push(this.time[i] / this.before[i]);
    }
    if (ratios.length) this.pace = median(ratios);

    // Anchor at the last locked boundary; solve the rest with the analysed pauses.
    let anchor = 0;
    for (let i = this.n - 1; i >= 1; i--) if (this.locked[i]) { anchor = i; break; }
    const anchorTime = this.time[anchor];
    // Pass Infinity for the duration: streaming times must not be clamped to the
    // analysed frontier (the seek clamps already); only matching is bounded.
    const result = alignDetailed(this.before.slice(anchor), usable, this.pace, Infinity, anchorTime, analysedTo);
    if (!result) return;
    // Provisional times for the unlocked tail (contiguous solved prefix only;
    // once a boundary is past the analysed frontier, it and every later one get
    // no time).
    for (let j = 1; j < result.chosen.length; j++) {
      const i = anchor + j;
      if (this.locked[i]) continue;
      const estimate = anchorTime + (this.before[i] - this.before[anchor]) * this.pace;
      const reach = Math.max(2.5, 0.15 * (estimate - anchorTime));
      const option = result.chosen[j];
      if (option.length > 0) {
        this.time[i] = result.times[j];
        this.isMatched[i] = true;
        this.pauseLen[i] = option.length;
      } else if (analysedTo > estimate + reach) {
        this.time[i] = Math.max(0, estimate);
        this.isMatched[i] = false;
        this.pauseLen[i] = 0;
      } else {
        this.time[i] = NaN;
        this.isMatched[i] = false;
        for (let k = i; k < this.n; k++) if (!this.locked[k]) this.time[k] = NaN;
        break;
      }
    }
    this.lockPassed(analysedTo);
  }

  // Lock the contiguous prefix of boundaries the playhead has passed, but only
  // while each is confident (I4): a long pause, a small pace error, or at least
  // STREAM_CONFIRM_AHEAD_S of audio analysed past it. A boundary the playhead
  // has reached but that is not yet confident stays unlocked and re-solvable, so
  // the highlight holds at the previous sentence rather than jumping to a guess.
  private lockPassed(analysedTo: number): void {
    for (let i = 1; i < this.n; i++) {
      if (this.locked[i]) continue;
      if (Number.isNaN(this.time[i])) break; // past the analysed frontier
      if (this.time[i] > this.furthestPlayhead) break; // the playhead has not reached it
      let prev = 0;
      for (let a = i - 1; a >= 0; a--) if (this.locked[a]) { prev = a; break; }
      const err = this.boundaryPaceError(i, prev);
      const confident = this.pauseLen[i] >= STREAM_CONFIDENT_PAUSE_S || err <= STREAM_PACE_ERROR_OK;
      if (!confident && analysedTo < this.time[i] + STREAM_CONFIRM_AHEAD_S) break; // hold; confirm later
      this.locked[i] = true;
      if (Number.isNaN(this.firstDecidedAnalysed)) this.firstDecidedAnalysed = analysedTo;
    }
    this.checkLost();
  }

  // The relative pace error of boundary i measured from the previous locked
  // boundary: |segment − expected| / max(1, expected) (design I4, same as the
  // DP's pace term and checkLost).
  private boundaryPaceError(i: number, prev: number): number {
    const expected = (this.before[i] - this.before[prev]) * this.pace;
    const segment = this.time[i] - this.time[prev];
    return Math.abs(segment - expected) / Math.max(1, expected);
  }

  private checkLost(): void {
    // The last window of locked interior boundaries.
    const window: number[] = [];
    for (let i = this.n - 1; i >= 1 && window.length < STREAM_LOST_WINDOW; i--) if (this.locked[i]) window.push(i);
    if (window.length < STREAM_LOST_WINDOW) return; // not enough history yet
    const matched = window.filter((i) => this.isMatched[i]);
    const errors = matched.map((i) => {
      let prev = 0;
      for (let a = i - 1; a >= 0; a--) if (this.locked[a]) { prev = a; break; }
      return this.boundaryPaceError(i, prev);
    });
    if (matched.length < STREAM_LOST_MIN_MATCHED || (errors.length > 0 && median(errors) > STREAM_LOST_PACE_ERROR)) {
      this.state = 'lost';
      this.lostCount++;
    }
  }

  // Per-sentence times for the controller's seek map. A boundary with no solved
  // time yet gets a cheap running estimate (single pass, no rescan). Not clamped
  // to the analysed frontier — the seek guards clamp (design item 6).
  times(): number[] {
    const out = new Array(this.n);
    let lastTime = 0;
    let lastBefore = 0;
    for (let i = 0; i < this.n; i++) {
      if (!Number.isNaN(this.time[i])) {
        out[i] = this.time[i];
        lastTime = this.time[i];
        lastBefore = this.before[i];
      } else {
        out[i] = lastTime + (this.before[i] - lastBefore) * this.pace;
      }
    }
    return out;
  }

  // Which boundaries the highlight may be on: the locked (frozen) ones (I1/I4).
  decided(): boolean[] {
    if (this.state !== 'tracking') return new Array(this.n).fill(false);
    return this.locked.slice();
  }

  // Which boundaries the user may Alt+click / preview / Next to: any with a
  // solved time inside the analysed audio, even if the playhead has not reached
  // them yet (design item 1). A seek there locks through the target next tick.
  available(): boolean[] {
    if (this.state !== 'tracking') return new Array(this.n).fill(false);
    return this.time.map((t, i) => i === 0 || !Number.isNaN(t));
  }

  metrics(): { status: string; frozen: number; firstDecidedAnalysed: number; lostCount: number } {
    return { status: this.state, frozen: this.locked.filter(Boolean).length, firstDecidedAnalysed: this.firstDecidedAnalysed, lostCount: this.lostCount };
  }
}

// A `class` declaration is not a property of the global object the way a
// `function` declaration is, so unit tests (which eval the unwrapped script at
// global scope) reach the aligner through this factory. In the shipped build
// everything is wrapped in its own scope, so nothing leaks to the page (the
// release guard enforces the wrapper).
function makeStreamAligner(weights: number[]): StreamAligner {
  return new StreamAligner(weights);
}

// The message element whose Read aloud started the clip
// (the same search the interceptor uses to tell which message was clicked)
function replyForButton(button: Element): Element | null {
  let node: Element | null = button;
  for (let depth = 0; node && depth < MESSAGE_ID_SEARCH_DEPTH; depth++, node = node.parentElement) {
    // Stay inside a message: never climb to <body>/<html>, where querySelector
    // would match the first message anywhere on the page. A toolbar button that
    // isn't inside a message (e.g. a composer or file-chip button) then maps to
    // no reply, so its label can't be mistaken for a Read aloud label.
    if (node === document.body || node === document.documentElement) break;
    const holder = node.matches(MESSAGE_ID_SELECTOR) ? node : node.querySelector(MESSAGE_ID_SELECTOR);
    if (holder) return holder;
  }
  return null;
}

// Must match src/interceptor.ts
const MESSAGE_SOURCE = 'chatgpt-read-aloud-controls';
const AUDIO_ELEMENT_ID = 'chatgpt-read-aloud-controls-audio';
const MEDIA_TITLE = 'ChatGPT Read Aloud'; // must match src/interceptor.ts

// A read-aloud request follows its button click almost at once
const CLICK_TO_REQUEST_MS = 1500;
// A menu (Read aloud under "More actions") belongs to the button that opened
// it this recently
const MENU_CLICK_WINDOW_MS = 10_000;
// After continuous listening clicks the next reply, how long its request may
// take to start (a menu has to open first)
const ADVANCE_TIMEOUT_MS = 4000;
// How long the "couldn't start the next reply" notice shows before closing
const NOTICE_MS = 4000;
// Autoplay also reads a brand-new reply once ChatGPT finishes generating it.
// "Finished" is judged by the thread going quiet: after a mutation in the
// conversation, we wait this long with no further mutation (so the streamed
// text has stopped changing) before treating the reply as done. The stop
// control being gone and the reply carrying its own Read aloud button are
// checked too (see scanForNewReply).
const NEW_REPLY_SETTLE_MS = 1000;
// A new reply is read only on positive evidence that a generation just
// finished. The thread observer checks for the Stop control at most this often.
const GENERATION_CHECK_MS = 250;
// Where the most recent Read aloud's button label (and menu-item label, if it
// lived under "More actions") is remembered, so Autoplay can find a brand-new
// reply's own Read aloud button even on a fresh page load, in whatever language
// the page is in. The extension never hard-codes that label. Kept only while
// Autoplay is on (privacy.md).
const READ_ALOUD_SIGNATURE_KEY = 'chatgpt-read-aloud-controls:readaloud';
// The remembered label is short interface text ("Read aloud"); refuse anything
// longer, so a stray long aria-label can never be stored.
const READ_ALOUD_LABEL_MAX = 80;
// Web Locks name: only one ChatGPT tab auto-reads a given new reply at a time.
// A tab holds it for as long as it plays a clip: shared for a clip its user
// started (any number of tabs may), exclusive for a new reply Autoplay
// started. Autoplay in another tab asks for it exclusively, so it gets it only
// while no tab is playing, and otherwise waits (RT-104). Always asked for with
// ifAvailable, never queued: a tab that is closed, crashes or is frozen can
// then never be handed the lock while it cannot give it back.
const AUTOREAD_LOCK = 'chatgpt-read-aloud-controls:autoread';
// A tab that stops playing says so on this channel (one fixed word), so a tab
// whose new reply is waiting can read it at once. Without the channel, or if
// the other tab was closed, the waiting tab finds out by asking again this often.
const TABS_CHANNEL = 'chatgpt-read-aloud-controls:tabs';
const OTHER_TAB_RETRY_MS = 2000;
// While a clip plays here without the lock (another tab was auto-reading when
// it started), how often to ask for it again
const PLAYING_LOCK_RETRY_MS = 1000;
// How many auto-starts in a row may find no request before the remembered
// Read aloud label is taken to be wrong and forgotten (RT-114)
const MISSED_STARTS_TO_FORGET = 2;
// Release the auto-read lock if the clip it started sits paused this long, so a
// tab left paused can't hold it and block other tabs from auto-reading.
const AUTOREAD_PAUSE_RELEASE_MS = 30_000;
// Playback that ran out of audio shows "Buffering…" only once it has lasted
// this long, so a seek settling or a one-chunk hiccup shows nothing...
const BUFFERING_AFTER_MS = 300;
// ...and only with this little audio left ahead of the playhead: with more,
// the element is busy seeking or decoding, not starved.
const STARVED_AHEAD_S = 0.5;
// Starved this long with no new audio arriving: say that it stopped arriving.
const NO_AUDIO_MS = 20_000;
// A clip whose download broke off has played out with this little left ahead
const PLAYED_OUT_S = 0.1;
// How long a request may go unanswered before the player says so...
const STILL_WAITING_MS = 18_000;
// ...and before Autoplay and the cross-tab lock stop waiting on it. The first
// audio normally arrives within a few seconds (a 192 s clip was measured fully
// downloaded in 9 s), so a minute of silence is far outside a slow answer.
// Giving up early costs little, because nothing is cancelled: ChatGPT's
// request is left alone, and if the answer does come the clip still plays.
// Waiting longer only keeps new replies queued behind a request that is dead.
const NO_RESPONSE_RELEASE_MS = 60_000;
const LOADING_CHECK_MS = 250;
// The status line that stands in for the tips while playback is held up
// Try again (pressing ChatGPT's own Read aloud for the reply that failed):
// how often it looks at the page while it works,
const RETRY_STEP_MS = 100;
const PLACE_STEP_S = 5; // a broken download playing out: how often its place is noted
// how long ChatGPT's control may take to offer Read aloud again after its own
// Stop was pressed (a read-aloud whose audio stopped arriving),
const RETRY_STOP_WAIT_MS = 3000;
// how long a "More actions" menu may take to show its Read aloud item,
const RETRY_MENU_WAIT_MS = 1500;
// and how often an offered button is checked against the page, so it is
// withdrawn when the reply leaves it (or the chat changes) and never does
// nothing when pressed.
const RETRY_OFFER_CHECK_MS = 1000;
// "Change shortcuts" pressed again this soon is the same press (a double click)
const SETTINGS_REPEAT_MS = 1000;
// Resume after a failure: how far before the old position playback picks up
// (the new download may be another voice or pace, so the old position is
// only roughly right: always earlier, never later), the earliest place worth
// keeping (before that, starting over loses nothing), and how far back a
// sentence start may be to be preferred to a plain time.
const RESUME_BACK_S = 5;
const RESUME_MIN_S = 2;
const RESUME_SENTENCE_WINDOW_S = 10;
// How long "Copied" stays on the Copy details action
const COPIED_MS = 2000;
// A finished clip is "far too short for its reply" (RT-99) when the text
// would take at least this long at the fastest pace the seek map accepts
// (SEEK_RATE_MIN), and the clip is under this share of that. Counted per
// character (speechWeight), never per word, so it holds for languages
// written without spaces.
const SHORT_CLIP_MIN_EXPECTED_S = 30;
const SHORT_CLIP_SHARE = 0.5;

type PlayerNotice = 'buffering' | 'stalled' | 'waiting';

// A failure sentence in two forms: `full` ends by saying what to do ("Try Read
// aloud again."), `short` leaves that to the Try again button beside it. A
// null short means pressing Read aloud again would not help (only a page
// reload does), so no button is offered.
interface FailureCopy {
  full: string;
  short: string | null;
  // The line "Copy details" copies for this failure (see detailsLine)
  details: string;
}

// What started a clip: a Read aloud button, or a menu item under one. The
// index (among same-labelled buttons) finds the next one if ChatGPT re-renders.
type ClickSource = {
  button: HTMLElement;
  label: string;
  index: number;
  menuItemLabel?: string;
  at: number;
  page: string; // the conversation it was clicked in (location.pathname)
  // The reply's message id, captured at click time so the seek map survives
  // the button and reply being remounted later (RT-73)
  messageId: MessageId | null;
  // A second, different labelled button was clicked in the same message just
  // before the request (e.g. Read aloud then Copy): which one started the
  // read-aloud is ambiguous, so its label must not be remembered as Read aloud.
  ambiguous?: boolean;
};

const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3];

// How far the skip buttons, shortcuts, ←/→ and media skip keys move, in seconds
const SKIP_LENGTHS = [5, 10, 15, 30];
const DEFAULT_SKIP = 10;

// Remembered speed and volume (per browser, via localStorage)
const PREFS_STORAGE_KEY = 'chatgpt-read-aloud-controls:prefs';
interface PlayerPrefs {
  speed: number;
  volume: number;
  muted: boolean;
  continuous: boolean; // play the next reply when a clip ends
  followAlong: boolean; // highlight the sentence being read; Alt+click to seek
  skip: number; // one of SKIP_LENGTHS
}
function loadPrefs(): PlayerPrefs {
  const prefs: PlayerPrefs = { speed: 1, volume: 1, muted: false, continuous: false, followAlong: true, skip: DEFAULT_SKIP };
  try {
    const saved = JSON.parse(localStorage.getItem(PREFS_STORAGE_KEY) || '{}') as Partial<PlayerPrefs>;
    if (SPEEDS.includes(saved.speed as number)) prefs.speed = saved.speed as number;
    if (typeof saved.volume === 'number' && saved.volume >= 0 && saved.volume <= 1) prefs.volume = saved.volume;
    if (typeof saved.muted === 'boolean') prefs.muted = saved.muted;
    if (typeof saved.continuous === 'boolean') prefs.continuous = saved.continuous;
    if (typeof saved.followAlong === 'boolean') prefs.followAlong = saved.followAlong;
    if (SKIP_LENGTHS.includes(saved.skip as number)) prefs.skip = saved.skip as number;
  } catch {
    // unavailable or corrupt: defaults
  }
  return prefs;
}
function savePrefs(prefs: PlayerPrefs): void {
  try {
    localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // unavailable (private mode, blocked): settings just won't persist
  }
}

// The label of the button that last started a read-aloud (and the menu-item
// label, when Read aloud lived under "More actions"). Remembered so Autoplay
// can find a brand-new reply's own Read aloud button, by the same label, even
// after a reload. Kept apart from PlayerPrefs so the prefs shape is unchanged.
interface ReadAloudSignature {
  label: string;
  menuItemLabel?: string;
}

// Minimal shape of the Web Locks API we use (navigator.locks); feature-detected,
// so the extension works unchanged where it is absent.
interface AutoReadLockManager {
  request(
    name: string,
    options: { ifAvailable: boolean; mode?: 'shared' | 'exclusive' },
    callback: (lock: unknown) => unknown,
  ): Promise<unknown>;
}
function loadReadAloudSignature(): ReadAloudSignature | null {
  try {
    const saved = JSON.parse(localStorage.getItem(READ_ALOUD_SIGNATURE_KEY) || 'null') as Partial<ReadAloudSignature> | null;
    if (saved && typeof saved.label === 'string' && saved.label) {
      return typeof saved.menuItemLabel === 'string' && saved.menuItemLabel
        ? { label: saved.label, menuItemLabel: saved.menuItemLabel }
        : { label: saved.label };
    }
  } catch {
    // unavailable or corrupt: Autoplay just won't auto-start new replies until
    // the next read-aloud re-records the label
  }
  return null;
}
function saveReadAloudSignature(signature: ReadAloudSignature): void {
  try {
    localStorage.setItem(READ_ALOUD_SIGNATURE_KEY, JSON.stringify(signature));
  } catch {
    // unavailable: just won't persist across reloads
  }
}

// Persisted player geometry (per browser, via localStorage)
const GEOMETRY_STORAGE_KEY = 'chatgpt-read-aloud-controls:geometry';

// One-time coach marks already shown (per browser, via localStorage), e.g. the
// first time Follow along becomes available (RT-72)
const COACH_STORAGE_KEY = 'chatgpt-read-aloud-controls:coach';


// Rating prompt: shown in the player from the Nth clip on, until the user
// rates or dismisses it. Only for the Chrome Web Store build — other stores
// (e.g. Edge Add-ons) give the extension a different id.
const RATING_STORAGE_KEY = 'chatgpt-read-aloud-controls:rating';
const RATING_PROMPT_AFTER_PLAYS = 5;
const CHROME_WEB_STORE_ID = 'bgilonanhcpkjfeldiaalcnmilafljac';
const CHROME_WEB_STORE_REVIEWS_URL = `https://chromewebstore.google.com/detail/${CHROME_WEB_STORE_ID}/reviews`;

interface RatingState {
  plays: number;
  done: boolean;
}

// Localized UI string from _locales, with an English fallback
// Localized string from _locales (generated by scripts/gen_locales.py).
// $1, $2… are replaced by `subs`; the English fallback covers tests and an
// invalidated extension context.
// After an extension update the old script can no longer read its strings
// (RT-105): the ones it has already read are remembered, so what it shows from
// then on stays in the user's language. (Only strings without substitutions:
// those with them, like a time, differ on every call.)
const translated = new Map<string, string>();
function t(key: string, fallback: string, subs: string[] = []): string {
  let message = '';
  try {
    message = chrome.i18n.getMessage(key, subs);
  } catch {
    // extension context invalidated (e.g. after an update)
  }
  if (!subs.length) {
    if (message) translated.set(key, message);
    else message = translated.get(key) ?? '';
  }
  return message || fallback.replace(/\$(\d)/g, (_, n: string) => subs[Number(n) - 1] ?? '');
}

// Whether this script still belongs to a running extension. After an update
// (or a reload at chrome://extensions) Chrome cuts the old content script off:
// chrome.runtime.id goes away, messages to the service worker throw, and
// shortcuts no longer reach this page until it is reloaded (RT-105).
function extensionAlive(): boolean {
  try {
    return !!chrome.runtime?.id;
  } catch {
    return false;
  }
}

// For text placed in the player's innerHTML (translations are data)
function esc(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

// The skip texts are translated for 10 seconds. For another length the number is
// swapped, in the digits the translation uses. 5, 10, 15 and 30 take the same
// form of "seconds" in every language here but these three.
const SECONDS_FORMS: Record<string, { when: (n: number) => boolean; from: string; to: string }> = {
  ar: { when: (n) => n > 10, from: 'ثوانٍ', to: 'ثانية' },
  lt: { when: (n) => n < 10, from: 'sekundžių', to: 'sekundes' },
  ro: { when: (n) => n >= 20, from: 'secunde', to: 'de secunde' },
};
function forSkipLength(text: string, seconds = loadPrefs().skip): string {
  if (seconds === DEFAULT_SKIP) return text;
  const form = SECONDS_FORMS[t('langTag', 'en')];
  const noun = form?.when(seconds) ? text.replace(form.from, form.to) : text;
  return noun
    .replace('10', String(seconds))
    .replace('۱۰', String(seconds).replace(/\d/g, (digit) => '۰۱۲۳۴۵۶۷۸۹'[Number(digit)]));
}

const NO_TIME = '–:––'; // the total time while it is not known

const TIP_INTERVAL_MS = 6000;
const TIP_FADE_MS = 250;

// Tips: shown under the controls while the player is open, rotating. Shortcut tips show the user's actual
// keys (from chrome.commands, via the service worker), so a changed or
// unassigned key is never advertised wrongly.
// `control` is the player control each command acts like: its tooltip and
// accessible description carry the key (RT-106).
const SHORTCUT_TIPS: { command: string; key: string; fallback: string; control: string; seek?: boolean; skip?: boolean }[] = [
  { command: 'rewind', key: 'cmdRewind', fallback: 'Rewind 10 seconds', control: '.skip-backward', skip: true },
  { command: 'play-pause', key: 'cmdPlayPause', fallback: 'Play / pause', control: '.play-pause-button' },
  { command: 'forward', key: 'cmdForward', fallback: 'Forward 10 seconds', control: '.skip-forward', skip: true },
  // Only when there is a sentence to return to, like the sentence-click tip
  { command: 'back-to-reading', key: 'pBackToReading', fallback: 'Back to reading', seek: true, control: '.back-to-reading' },
  // No default key: Chrome allows four, and all four are taken
  { command: 'previous-reply', key: 'pPrevReply', fallback: 'Previous reply', control: '.reply-previous' },
  { command: 'next-reply', key: 'pNextReply', fallback: 'Next reply', control: '.reply-next' },
];
const shortcutName = (tip: (typeof SHORTCUT_TIPS)[number]): string =>
  tip.skip ? forSkipLength(t(tip.key, tip.fallback)) : t(tip.key, tip.fallback);
const MEDIA_KEYS = ['⏮\uFE0E', '⏯\uFE0E', '⏭\uFE0E'];
const ARROW_KEYS = ['←', '→'];
const MAC_KEY_NAMES: Record<string, string> = { '⌃': 'Ctrl', '⇧': 'Shift', '⌥': 'Option', '⌘': 'Cmd' };
// The names aria-keyshortcuts expects (KeyboardEvent key values)
const ARIA_KEY_NAMES: Record<string, string> = {
  Ctrl: 'Control',
  MacCtrl: 'Control',
  Option: 'Alt',
  Cmd: 'Meta',
  Command: 'Meta',
};

interface LoadingTip {
  keys: string[];
  label: string;
  seek?: boolean; // only when the reply can be seeked by text
}

// Chrome reports shortcuts as "Alt+Shift+J", or on macOS as "⌃⇧J"
function shortcutKeys(shortcut: string): string[] {
  if (shortcut.includes('+')) return shortcut.split('+');
  const keys: string[] = [];
  let rest = '';
  for (const char of shortcut) {
    if (MAC_KEY_NAMES[char]) keys.push(MAC_KEY_NAMES[char]);
    else rest += char;
  }
  if (rest) keys.push(rest);
  return keys;
}

// lost: this page has lost its connection to the extension (RT-105), so the
// shortcut keys do nothing here. Say what brings them back, instead of
// advertising them. Media keys and the sentence click still work.
function loadingTips(shortcuts: Record<string, string>, lost = false): LoadingTip[] {
  const tips: LoadingTip[] = lost
    ? [{ keys: [], label: t('pReloadForShortcuts', 'Reload this page to use shortcuts') }]
    : SHORTCUT_TIPS.filter((tip) => shortcuts[tip.command]).map((tip) => ({
        keys: shortcutKeys(shortcuts[tip.command]),
        label: shortcutName(tip),
        seek: tip.seek,
      }));
  tips.push({ keys: MEDIA_KEYS, label: t('pMediaKeys', 'Media keys work too') });
  tips.push({ keys: [isMacPlatform() ? 'Option' : 'Alt'], label: t('pSeekTip', '+ click a sentence to play from there'), seek: true });
  return tips;
}

interface PlayerGeometry {
  left?: number;
  top?: number;
  width?: number;
}

class ChatGPTReadAloudController {
  private audioPlayer: HTMLAudioElement | null = null;
  private playerUI: HTMLElement | null = null;
  private currentState: AudioPlayerState = {
    isPlaying: false,
    currentTime: 0,
    duration: 0,
    volume: 1,
    audioUrl: null,
    hasError: false,
    errorMessage: '',
    isLoading: false,
    playbackRate: 1.0,
    isMuted: false,
  };
  private pendingRequestId: string | null = null;
  // Play/pause pressed while a clip loads: pause it as soon as it binds
  private pauseWhenBound = false;
  // The clip was started by continuous listening, not by the user
  private autoAdvancing = false;
  private replyEnd: -1 | 1 | null = null; // a search found no reply on this side of the current one
  private replySearch: {
    direction: -1 | 1;
    scroller: Element;
    origin: number; // where the page was, to go back to
    place: number; // where the reply being read was last seen
    past: boolean; // gone beyond the reply being read
    without: Set<string>; // replies seen to have no Read aloud button
    done: ((button: HTMLElement | null) => void) | null; // Autoplay's search: what was found
    hops: number;
    stuck: number; // looks in a row that could not scroll further
    nextAt: number;
    deadline: number;
    timer: number;
  } | null = null;
  private placedAt = 0; // the playhead when rememberPlace last looked
  private jumpedUntil = 0; // scroll events until then are our own jump to a reply
  private replyPressedAt = 0; // Previous / Next pressed, and no request seen since
  private focusToken = 0;
  // Where keyboard focus sat before the player pulled it in, so closing or a
  // clip ending can hand it back (RT-82)
  private focusReturnTarget: HTMLElement | null = null;
  // The last input the user made anywhere on the page. :focus-visible is
  // unreliable for the fold decision (Chrome keeps it on after a mouse-opened
  // menu or a lone Shift), so we track modality ourselves (RT-65).
  private lastInputModality: 'pointer' | 'keyboard' = 'pointer';
  // Set while we move focus into the player ourselves, so that programmatic
  // open-focus does not read as the user keyboard-focusing the pill (RT-65)
  private movingFocusIn = false;
  // The position the user dragged the pill to, kept separate from the live
  // (possibly viewport-clamped) position so growing the window back restores
  // where they put it rather than the shrunk-in spot (RT-83).
  private intendedPosition: { left: number; top: number } | null = null;
  private collapseTimer: number | null = null;
  // Where phrases begin in the current clip (ends of its pauses), for skips
  private phraseStarts: number[] = [];
  private pauses: number[][] = [];
  // Provisional phrase starts/pauses from PAUSES_PARTIAL while the clip is
  // still streaming, so skips can phrase-snap before the final PAUSES arrives.
  // The final PAUSES (which sets pausesKnown) replaces these.
  private provisionalPhraseStarts: number[] = [];
  private provisionalPauses: number[][] = [];
  // Highest analysed time (seconds) seen in a PAUSES_PARTIAL for this clip;
  // partials must only move forward, so a smaller value is stale or forged.
  private lastPartialTo = -1;
  // One canary per clip when a clicked reply can't be found (RT-68)
  private warnedNoReply = false;
  // Sentences of the reply being read, with their start times (or null)
  private seekMap: SeekMap | null = null;
  // The anchor the current clip wants a map for (message id + page). Kept while
  // the reply is eligible, so the poll can rebuild the map after ChatGPT
  // remounts the reply or after a switch away and back (RT-73). Null means
  // "don't bother retrying" (no clip, Follow along off, or structurally no map).
  private seekMapWanted: (MessageId & { page: string }) | null = null;
  private lastSeekMapAttempt = 0;
  // Bounded retries while a remounted reply's text is still settling (RT-73/#6).
  // The last DOM text seen while waiting, so we can build as soon as it stops
  // changing between polls instead of waiting out the whole budget (C3).
  private seekMapRetries = 0;
  private seekMapSettleText: string | null = null;
  // The last timed sentences, keyed by the actual inputs (message id, duration,
  // the pause array by identity, and the text), so repeated markLoaded /
  // Follow-along toggles don't rerun the alignment DP (RT-91)
  private sentenceCache:
    | { id: MessageId; duration: number; pauses: number[][]; text: string; sentences: Sentence[] | null }
    | null = null;
  // ---- Follow along while streaming (1.8.0 PR 2, behind STREAM_FOLLOW_FLAG) ----
  // The incremental aligner for the clip currently streaming in, and the reply
  // text it was built for (a change resets it, I6). streamSentences is the same
  // array the live seekMap points at while streaming, so refreshing the aligner
  // updates the map in place. streamRefused: the text-side gates failed at bind
  // (code/table/math, number-heavy, <2 sentences), so Follow is unavailable for
  // this clip without waiting. streamUnsynced: the aligner lost the pace, so the
  // highlight is cleared but the map is kept (preserving the auto-scroll hold).
  private streamAligner: StreamAligner | null = null;
  private streamText = '';
  private streamSentences: Sentence[] | null = null;
  private streamRefused = false;
  private streamUnsynced = false;
  // Diagnostics logged once when a streamed clip's final map is built (design E).
  private streamMetricsLogged = false;
  // Reconcile hold (design E): the index of the streaming sentence to keep shown
  // until the final map catches up to it (-1 = no hold). Cleared on a user seek.
  private reconcileHoldIndex = -1;
  // Throttle the streaming DP re-solve to ≤ 1/s unless a new usable pause closed.
  private lastStreamSolveAt = 0;
  private lastStreamUsablePauses = 0;
  // Throttle the per-poll reply-discovery probe while a streaming clip's reply
  // is not yet in the DOM (design nit: don't query every 100 ms).
  private lastStreamProbeAt = 0;
  // Set once PAUSES has arrived for the current clip (even if empty), so the
  // Follow button can tell "still waiting" from "no pauses, no highlight" (RT-84)
  private pausesKnown = false;
  // When the current clip's duration became known, to time out the Follow
  // button's "loading" state if no PAUSES ever arrives (RT-84)
  private loadedAt = 0;
  // onSeekMapAvailable runs once per clip (not again on a remount rebuild)
  private seekMapAnnounced = false;
  // The Follow button's last-painted state, so refreshFollowButton can run every
  // poll tick without churning the DOM
  private followButtonState = '';
  // Keep the player unfolded until this time, so a one-time coach mark is seen
  // (RT-72)
  private tipHoldUntil = 0;
  private highlighted = -1;
  private pointerDown = false;
  // Continuous listening: the page button that started the current clip. Its
  // label (in the page's language) finds the next reply's Read aloud button.
  private lastClicked: ClickSource | null = null;
  private currentSource: ClickSource | null = null;
  // Autoplay "read new replies": while Autoplay is on, watch the conversation
  // for a brand-new assistant reply finishing generation and read it. The
  // observer is connected only while Autoplay is on (disconnected otherwise).
  private newReplyObserver: MutationObserver | null = null;
  // Set after each thread mutation; fires scanForNewReply once mutations stop
  // for NEW_REPLY_SETTLE_MS (the "text has stopped changing" signal).
  private newReplySettleTimer: number | null = null;
  // Message ids already accounted for, so they never auto-start: everything
  // present when the watch began (or when the conversation changed), plus every
  // reply already read (by the user or by Autoplay). Scoped to newReplyPage.
  private seenReplies = new Set<string>();
  // The conversation (location.pathname) seenReplies belongs to; a change means
  // the user switched chats, so we re-snapshot and never auto-start on the switch.
  private newReplyPage = '';
  // The label Autoplay uses to find a new reply's own Read aloud button.
  private readAloudSignature: ReadAloudSignature | null = null;
  // Positive evidence that ChatGPT generated something since the last quiet
  // scan (its Stop control was seen). Only then is a new reply read — a node
  // merely appearing (load hydration, lazy mount, a branch switch) is not enough.
  private generationSeen = false;
  private lastGenerationCheck = 0;
  // Message ids present while the Stop control was up (the reply being generated
  // and its prompt). If one is still connected after a URL change, it is the
  // same chat gaining its /c/<id> URL, not a switch to another chat.
  private generationIds = new Set<string>();
  // The user pressed ChatGPT's own Stop: the partial reply must not be read.
  // userStoppedIds are the message ids present at that click, so only that
  // partial is skipped — not a brand-new reply regenerated moments later.
  private userStopped = false;
  private userStoppedIds = new Set<string>();
  // While we hold the auto-read lock, when the clip we started was last playing,
  // so the lock can be released if it sits paused too long (blocking other tabs).
  private autoReadPausedSince = 0;
  // A new reply that could not be read at once: a clip is bound here (it is
  // read when that clip ends, never by cutting the current audio), or one is
  // playing in another tab (RT-104). Cleared on user Close/Escape, ChatGPT
  // Stop, a chat switch, or Autoplay off (clearQueue).
  // Oldest first, with when each finished
  private queuedReplies: { id: string; at: number }[] = [];
  // Autoplay waiting for the page to be shown (waitForPage), and whether another
  // tab said meanwhile that it was left paused
  private pageTimer: number | null = null;
  private pauseHeard = false;
  // Set after an auto-start click; fires if no synthesize request follows, so a
  // click that did nothing can't wedge the chain (autoAdvancing stuck).
  private advanceTimer: number | null = null;
  // Releases the cross-tab lock held while a clip plays here (see AUTOREAD_LOCK).
  private releaseAutoReadLock: (() => void) | null = null;
  // An answer from the lock manager is awaited: for a clip of this tab's own
  // (shared), or to auto-read the queued reply (exclusive)
  private playingLockAsked = false;
  private autoReadLockAsked = false;
  private lastPlayingLockTry = 0;
  // The queued reply is waiting for another tab to stop playing (RT-104): the
  // timer that asks again, and the channel on which tabs say they stopped
  private otherTabTimer: number | null = null;
  private tabsChannel: BroadcastChannel | null = null;
  // Auto-starts in a row that were followed by no request (RT-114)
  private missedAutoStarts = 0;
  // The queued reply was started after a failure. If that start fails too,
  // nothing more is started: one failure never becomes a run of clicks (RT-103).
  private startedAfterFailure = false;
  // Autoplay "More actions" clicks waiting for their menu item, numbered; those
  // up to menuClicksCancelled were cancelled by Close or Stop (RT-113)
  private menuClickRun = 0;
  private menuClicksCancelled = 0;
  // The download broke off while this clip was streaming, and what had arrived
  // is playing out (RT-96): the sentence to show once it has. Null otherwise.
  private cutShortError: FailureCopy | null = null;
  // The error on show without its closing instruction, for when the Try again
  // button is beside it; null when that button must not be offered for it
  private errorRetryShort: string | null = null;
  // The error on show as the line "Copy details" copies
  private errorDetails = '';
  private copiedTimer: number | null = null;
  // Where the listener was when a read-aloud failed partway (seconds into the
  // clip), in which reply and chat, and the request it now belongs to: the
  // one that failed, then the one that resumes it. The interceptor is told
  // (RESUME_PLACE) and starts that reply's next read-aloud there. Kept in
  // memory only, never stored. Null: start at 0:00, as always.
  private resumePlace: { messageId: string; page: string; time: number; requestId: string; told: string } | null = null;
  // The clip being attached was started at the place: say so once it plays
  private resumedToSay = false;
  // The highest request number seen starting. A clip with a higher one began
  // before this script was listening (RT-118).
  private lastRequestNumber = 0;
  // Replies already reported as having a clip far too short (RT-99)
  private shortClipWarned = new Set<string>();
  // A Try again in progress: which step it is on, and until when it waits
  private retry: {
    phase: 'start' | 'menu' | 'request';
    stopped: boolean; // ChatGPT's own Stop was pressed first
    deadline: number;
    timer: number;
    // Scrolling to have ChatGPT draw the control (lookForRetried)
    look?: { scroller: Element; origin: number; hops: number; nextAt: number; deadline: number };
  } | null = null;
  // A Try again that started nothing is not offered again for that failure
  private retryGaveUp = false;
  private retryWatch: number | null = null;
  // When playback last ran out of audio (the element's "waiting") without
  // resuming since; 0 when it is not starved (RT-97)
  private starvedSince = 0;
  // Where the playhead was when it ran out: once it is past there, playback
  // has resumed, whichever events did or did not fire
  private starvedAt = 0;
  // The buffered end last seen and when it last moved (audio still arriving)
  private lastBufferedEnd = 0;
  private bufferGrewAt = 0;
  private warnedStalled = false;
  // What the status line currently says in place of a tip, if anything
  private notice: PlayerNotice | null = null;
  // When the request being waited on went out, and the timer watching it (RT-98)
  private loadingSince = 0;
  private loadingTimer: number | null = null;
  // The request has gone unanswered for so long that Autoplay and the
  // cross-tab lock no longer wait for it (the player itself still does)
  private requestOverdue = false;
  private tipIndex = Math.floor(Math.random() * (SHORTCUT_TIPS.length + 1));
  private tips: LoadingTip[] | null = null;
  // The user's shortcut keys as the service worker last reported them, by
  // command ('' = no key assigned). null: unknown (the worker could not say,
  // or this browser has no shortcuts) — shown as nothing, never as "Not set".
  // undefined: not answered yet.
  private shortcuts: Record<string, string> | null | undefined = undefined;
  // This page has lost its connection to the extension (RT-105)
  private contextLost = false;
  // "Change shortcuts" was pressed and the worker has not answered yet
  private openingSettings = false;
  private settingsAskedAt = 0;
  // The browser could not open its shortcut settings: say where to look
  private settingsUnavailable = false;
  // Keep the current tip for one rotation (used by the one-time Follow-along
  // coach mark, RT-72)
  private holdTip = false;
  private tipTimer: ReturnType<typeof setInterval> | null = null;
  private pollIntervalId: number | null = null;
  // Auto-scroll (part of Follow along): keep the spoken sentence in view by
  // scrolling ChatGPT's own scroll container.
  // A small nudge suspends following until this time (0 = not suspended).
  private autoScrollSuspendedUntil = 0;
  // A scroll that took the sentence off screen holds following indefinitely
  // until the chip, the sentence re-entering the band, or a new clip (owner 2026-12-07).
  private autoScrollHeld = false;
  // The user scrolled while this clip had no sentence map yet (still
  // downloading): when the map arrives, an off-screen sentence starts held
  // instead of jumping the page back (owner 2026-12-07 hold rule)
  private scrolledBeforeMap = false;
  // Our own scroll is animating: scroll events during it are ours, not the user's.
  private autoScrolling = false;
  // Where the spoken sentence last was, as the scrollTop that shows it, so we can
  // go back there after ChatGPT removes the reply from the page.
  private readingPlace: { scroller: Element; top: number } | null = null;
  private replyGoneAt = 0;
  // A "Back to reading" in progress (see stepReturn)
  private returning: {
    scroller: Element;
    origin: number;
    place: number;
    hops: number;
    nextAt: number;
    foundAt: number;
    steadyAt: number;
  } | null = null;
  // The in-flight scroll's start and expected target scrollTop, so a scroll
  // event that lands outside that path is recognised as the page's or the
  // user's, not ours (1.7.0 review P3).
  private autoScrollFrom = 0;
  private autoScrollTarget = 0;
  // The scroller's scrollHeight when the in-flight scroll began. An off-path
  // scroll while this height has changed is a layout shift (scroll anchoring,
  // late content), not a user scroll, so we re-aim instead of holding (P2-1).
  private autoScrollStartHeight = 0;
  private autoScrollEndTimer: number | null = null;
  // The conversation scroll container we are currently following inside.
  private currentScroller: Element | null = null;
  // A pointer button is down outside the player (scrollbar drag / selection drag):
  // hold following until it is released.
  private scrollPointerDown = false;
  // When the text selection last changed, so a stale selection stops holding.
  private lastSelectionChangeAt = 0;
  // The scroller's scrollHeight last poll, and when it last grew — a
  // selector-independent "still generating" signal (RT fail-open).
  private lastScrollHeight = 0;
  private scrollHeightGrewAt = 0;
  // Wall-clock time of the last media/Shift Previous press, for the double-press
  // "go to the sentence before" window.
  private lastPreviousPressAt = 0;
  // Re-measure placement only when the sentence changed or the page moved.
  private autoScrollEndListener: { scroller: Element; onEnd: () => void } | null = null;

  constructor() {
    debugLog('[ChatGPT Read Aloud Controller]: Initializing extension');
    debugLog('[ChatGPT Read Aloud Controller]: Current URL:', window.location.href);
    this.setupMessageListener();
    this.setupShortcutListener();
    this.trackReadAloudClicks();
    this.setupSeekByText();
    this.setupSeekPreview();
    this.setupAutoScroll();
    this.createPlayerUI(); // Player is always present
    // Autoplay may already be on from a previous session: start watching for
    // new replies, with every reply now on the page treated as pre-existing.
    this.readAloudSignature = loadReadAloudSignature();
    if (loadPrefs().continuous) this.startNewReplyWatch();
    // Clear a stale native-toolbar marker left by the removed backup feature.
    try {
      localStorage.removeItem('chatgpt-read-aloud-controls:nativeToolbar');
    } catch {
      // storage may be unavailable; nothing to clean up then
    }
    // Follow Autoplay changes made in another ChatGPT tab (shared localStorage):
    // start or stop the new-reply watch to match, and keep the button in step.
    window.addEventListener('storage', (event) => {
      if (event.key && event.key !== PREFS_STORAGE_KEY) return;
      this.syncContinuousButton();
      // Only toggle the watch on an actual change, so an unrelated prefs write
      // in another tab (e.g. volume) never resets the watch or drops the queue.
      const on = loadPrefs().continuous;
      if (on && !this.newReplyObserver) this.startNewReplyWatch();
      else if (!on && this.newReplyObserver) this.stopNewReplyWatch();
    });
    // A Read aloud pressed before this script loaded is already playing
    this.adoptClip();
    debugLog('[ChatGPT Read Aloud Controller]: Initialization complete');
  }

  // Keyboard shortcuts arrive from the service worker (src/background.ts).
  // Reply true only when we have a clip, so the worker can try another
  // ChatGPT tab otherwise.
  private setupShortcutListener(): void {
    chrome.runtime?.onMessage?.addListener((message, _sender, reply) => {
      // The worker already moved on to another tab: acting now would make
      // two tabs respond to one key press
      if (typeof message?.deadline === 'number' && Date.now() > message.deadline) return;
      if (!this.audioPlayer) {
        // Still loading here: claim the command, so it doesn't act on an
        // older clip in another tab
        if (this.pendingRequestId) {
          if (message?.command === 'play-pause') this.pauseWhenBound = !this.pauseWhenBound;
          else if (message?.command === 'previous-reply') this.goToReply(-1);
          else if (message?.command === 'next-reply') this.goToReply(1);
          reply(true);
        } else if (message?.command === 'play-pause' && this.heldByFailure()) {
          // A failure is on show with nothing to play: the only way on for
          // someone listening with the screen off (RT-126)
          this.tryAgain();
          reply(true);
        }
        return;
      }
      switch (message?.command) {
        case 'rewind':
          this.skipBackward();
          break;
        case 'play-pause':
          this.togglePlayPause();
          break;
        case 'forward':
          this.skipForward();
          break;
        case 'back-to-reading':
          // Same as clicking the chip, whether or not it is on screen
          this.resumeReading();
          break;
        case 'previous-reply':
          this.goToReply(-1);
          break;
        case 'next-reply':
          this.goToReply(1);
          break;
        default:
          return;
      }
      reply(true);
    });
  }

  // System media controls (keyboard media keys, headset buttons, macOS Now
  // Playing, the Windows media overlay). Operating systems only pass
  // play/pause and previous/next track to the browser — there is no "rewind"
  // key. Previous/next step by sentence when a seek map exists, otherwise skip
  // (by the chosen length); the seek (scrub) actions always skip. Play/pause is
  // left to the browser, and the player UI follows via its state polling.
  private bindMediaSession(): void {
    if (!('mediaSession' in navigator)) return;
    try {
      // A neutral title: without one the OS shows the tab title, which is the
      // conversation's title
      navigator.mediaSession.metadata = new MediaMetadata({ title: MEDIA_TITLE });
      const back = () => this.skipBackward();
      const forward = () => this.skipForward();
      navigator.mediaSession.setActionHandler('previoustrack', () => this.stepOrSkip(-1));
      navigator.mediaSession.setActionHandler('seekbackward', back);
      navigator.mediaSession.setActionHandler('nexttrack', () => this.stepOrSkip(1));
      navigator.mediaSession.setActionHandler('seekforward', forward);
    } catch {
      // Unsupported action in this browser: media keys are a nice-to-have
    }
  }

  // Handlers go with each clip. The title is cleared only when playback stops
  // for good (clearTitle): when a new clip replaces this one, the interceptor
  // has already set the title for it, and clearing it would briefly expose
  // the tab title.
  private unbindMediaSession(clearTitle = false): void {
    if (!('mediaSession' in navigator)) return;
    try {
      // Leave the page's own media session alone if it took over meanwhile
      if (navigator.mediaSession.metadata?.title !== MEDIA_TITLE) return;
      for (const action of ['previoustrack', 'seekbackward', 'nexttrack', 'seekforward'] as const) {
        navigator.mediaSession.setActionHandler(action, null);
      }
      if (clearTitle) navigator.mediaSession.metadata = null;
    } catch {
      // See bindMediaSession
    }
  }

  private setupMessageListener(): void {
    // Listen for messages posted by the MAIN-world interceptor (src/interceptor.ts)
    debugLog('[ChatGPT Read Aloud Controller]: Setting up message listener');
    window.addEventListener('message', (event: MessageEvent<SynthesizeMessage>) => {
      if (event.source !== window || event.data?.source !== MESSAGE_SOURCE) return;
      const message = event.data;
      // Every real interceptor message carries a request id. A forged page
      // message with none must not match an unbound player by undefined ===
      // undefined (RT-76).
      if (typeof message.requestId !== 'string') return;
      debugLog('[ChatGPT Read Aloud Controller]: Received message:', message.type);

      switch (message.type) {
        case 'REPLAY_UNAVAILABLE':
          this.noteRequest(message.requestId);
          this.cancelRetry(); // pressing Read aloud again cannot bring this clip back
          this.forgetResumePlace();
          this.autoAdvancing = false; // an Autoplay chain can't continue past this (RT-76)
          this.resetToInitialState();
          this.showPlayerDisabled();
          this.handleAudioError(
            t('pReplayUnavailable', 'This clip is no longer in memory. Reload the page to hear it again.'),
            null,
            detailsLine(null, { stage: 'replay', cause: 'unavailable' }),
          );
          this.afterFailure();
          break;

        case 'SYNTHESIZE_REQUEST_INTERCEPTED':
          // A request arrived, so an auto-start click (if any) worked: cancel its
          // recovery timeout before it unwedges a chain that is in fact starting.
          this.clearAdvanceTimeout();
          this.noteRequest(message.requestId);
          // A read-aloud is starting, whether Try again pressed for it or
          // not: Try again must not press anything more
          this.cancelRetry();
          this.retryGaveUp = false;
          this.replyPressedAt = 0;
          this.replyEnd = null;
          this.missedAutoStarts = 0; // the label found a button that works (RT-114)
          if (!this.autoAdvancing) this.startedAfterFailure = false; // the user's own click
          // The interceptor starts this one at the place: keep the place, now
          // for this request, in case it fails too. Anything else (another
          // reply, a replay) starts at 0:00 and the place is gone.
          if (this.resumePlace && message.resumed === true) this.resumePlace.requestId = message.requestId;
          else this.forgetResumePlace();
          // The user clicked "Read aloud": show the player right away in a
          // disabled state until the clip has downloaded
          this.resetToInitialState();
          this.pendingRequestId = message.requestId;
          // This tab has a clip of its own now: a queued reply is read when it
          // ends, and Autoplay in other tabs waits meanwhile (RT-104)
          this.stopWaitingForTabs();
          this.holdPlayingLock();
          this.startLoadingWatch();
          this.pauseWhenBound = false;
          this.focusToken++; // a pending focus move belonged to the old clip
          this.announce(t('pLoading', 'Loading audio'));
          // The source is the click only if the interceptor saw this request
          // is for the message clicked in (never a stray Copy/feedback click).
          this.currentSource =
            message.fromClick === true && this.lastClicked && Date.now() - this.lastClicked.at < CLICK_TO_REQUEST_MS
              ? this.lastClicked
              : null;
          if (this.currentSource) {
            this.recordReadAloudSignature(this.currentSource);
            // A reply being read (by the user or Autoplay) must never be
            // auto-started again by the new-reply watch.
            if (this.currentSource.messageId) {
              this.seenReplies.add(this.currentSource.messageId.value);
              this.unqueue(this.currentSource.messageId.value);
            }
          }
          this.showPlayerDisabled();
          break;

        // Audio started playing while it downloads: bind now. Seeking and
        // download unlock when it completes.
        case 'SYNTHESIZE_REQUEST_STREAMING':
          if (message.requestId === this.pendingRequestId && !this.audioPlayer) {
            this.bindCompletedAudio(message.requestId);
          } else {
            this.adoptClip(message.requestId); // only a clip whose start was missed (RT-118)
          }
          break;

        case 'PAUSES':
          if (message.requestId === this.audioPlayer?.dataset.requestId || message.requestId === this.pendingRequestId) {
            this.pauses = pausePairs(message.pauses);
            this.phraseStarts = phraseStartsFrom(this.pauses);
            // The interceptor always sends PAUSES once (empty when it has none),
            // so an empty list means "no pauses", not "still waiting" (RT-84).
            this.pausesKnown = true;
            // An approximate clip ignores the map and snapping at the point of
            // use (buildSeekMap, skips), so pauses can still be stored here.
            this.buildSeekMap();
          }
          break;

        case 'PAUSES_PARTIAL': {
          // Provisional pauses while the clip streams. Only for the current
          // request, and only until the final PAUSES (which replaces them).
          const current =
            message.requestId === this.audioPlayer?.dataset.requestId ||
            message.requestId === this.pendingRequestId;
          if (!current || this.pausesKnown) break;
          const to = Number(message.to);
          // `to` only ever advances; a smaller or non-numeric value is stale or
          // forged, so ignore it and the pauses that came with it.
          if (!Number.isFinite(to) || to < this.lastPartialTo) break;
          // Don't clamp `to` to the duration: while streaming, audio.duration is
          // the buffered end and lags the decoder, so clamping would drop real
          // pauses. Only an absurd value (well past the whole clip) is a forged
          // message — ignore it without advancing lastPartialTo (RT, Fable).
          const duration = this.audioPlayer?.duration || this.currentState.duration || Infinity;
          if (to > duration + 60) break;
          this.lastPartialTo = to;
          // A pause can never end after the analysed time; drop any that claim to.
          const incoming = pausePairs(message.pauses).filter(([, end]) => end <= to + 0.03);
          if (incoming.length) {
            this.provisionalPauses = pausePairs(this.provisionalPauses.concat(incoming));
            this.provisionalPhraseStarts = phraseStartsFrom(this.provisionalPauses);
          }
          // Follow along while streaming (behind the flag): build/refresh the
          // incremental aligner from the growing pause feed.
          this.pumpStreamFollow();
          this.refreshStreamAligner();
          break;
        }

        case 'SYNTHESIZE_REQUEST_COMPLETED':
          if (message.requestId === this.pendingRequestId && !this.audioPlayer) {
            this.forgetResumePlace(); // the whole clip is here: nothing left to fail
            this.bindCompletedAudio(message.requestId);
          } else if (this.audioPlayer?.dataset.requestId === message.requestId) {
            this.forgetResumePlace();
            if (this.audioPlayer.isConnected) this.finishStreaming();
            else this.followReplacedClip(message.requestId);
          } else {
            this.adoptClip(message.requestId); // only a clip whose start was missed (RT-118)
          }
          break;

        case 'SYNTHESIZE_REQUEST_FAILED': {
          // Loading, or already playing while it streamed in
          const streaming = message.requestId === this.audioPlayer?.dataset.requestId;
          if (message.requestId !== this.pendingRequestId && !streaming) break;
          debugLog('[ChatGPT Read Aloud Controller]: Request failed:', message.error);
          if (message.aborted) {
            // ChatGPT's own Stop (or a newer request) cancelled it: not an
            // error, and not the user closing our player — restore focus
            // quietly without scrolling the page (RT-82). The user's Stop also
            // drops a queued new reply; the Stop that Try again presses on its
            // way to starting the reply again does not (RT-103).
            this.stopAudio(true, this.retry !== null);
          } else if (streaming && message.buffered === true && this.audioPlayer && isStreaming(this.audioPlayer)) {
            // The download broke off, but the interceptor kept the element:
            // what already arrived plays to its end, and the error shows then
            // (RT-96). No "ended" fires for it, so Autoplay does not move on
            // as if the reply had been read through.
            this.cutShortError = this.failureCopy(message.reason, true, message.details);
            this.showCutShortLength();
            this.rememberPlace(); // Read aloud pressed by hand from here on resumes too (RT-127)
            this.checkCutShort(); // nothing left to play already: show it now
          } else if (streaming) {
            // The stream broke off with nothing to play: the interceptor
            // removed the element
            this.rememberPlace();
            this.resetToInitialState();
            this.showPlayerDisabled();
            this.failLoading(this.failureCopy(message.reason, false, message.details));
          } else {
            this.rememberPlace(); // (a resumed clip that failed before it played keeps its place)
            this.failLoading(this.failureCopy(message.reason, false, message.details));
          }
          break;
        }
      }
    });
  }

  // Tips rotate while the player is open: the old one fades out downward, the
  // next fades in upward. The keys are read once per opening, so a key changed
  // at chrome://extensions/shortcuts shows the next time the player opens.
  private startTips(): void {
    if (this.tipTimer) return;
    this.tips = null;
    this.tipTimer = setInterval(() => this.rotateTip(), TIP_INTERVAL_MS);
    this.refreshShortcuts();
  }

  // ---- Shortcuts people can learn (RT-105, RT-106) ----

  // Ask the service worker something; undefined when it cannot be reached
  // (which is also how a lost extension context is noticed).
  private askWorker(message: { type: string }): Promise<unknown> {
    let answer: Promise<unknown>;
    try {
      answer = extensionAlive() ? Promise.resolve(chrome.runtime.sendMessage(message)) : Promise.resolve(undefined);
    } catch {
      answer = Promise.resolve(undefined); // extension context invalidated
    }
    return answer.catch(() => undefined);
  }

  // Read the user's actual keys (content scripts can't read chrome.commands)
  // and put them wherever they show: the rotating tips, each control's
  // tooltip and description, and the Shortcuts list. Runs each time the
  // player opens, when the list opens, and when the user comes back to the
  // tab — so a key changed in the browser's settings shows without a reload,
  // and a key is never advertised after it was unassigned.
  private refreshShortcuts(): void {
    void this.askWorker({ type: 'get-shortcuts' }).then((answer) => {
      const known = answer !== null && typeof answer === 'object' ? (answer as Record<string, unknown>) : null;
      // Only strings, and only for our own commands, ever reach the page
      this.shortcuts =
        known &&
        Object.fromEntries(
          SHORTCUT_TIPS.map(({ command }) => {
            const keys = known[command];
            return [command, typeof keys === 'string' ? keys : ''];
          }),
        );
      this.checkContext();
      this.showShortcuts();
    });
  }

  // Notice a lost extension context (RT-105). Nothing is announced and the
  // pill is not opened for it: the hint takes the next turn in the tip line,
  // and the Shortcuts list says the same. Playback is not touched.
  private checkContext(): void {
    if (this.contextLost || extensionAlive()) return;
    this.contextLost = true;
    this.shortcuts = null; // the keys no longer reach this page
    this.tipIndex = 0; // the hint is the first tip
    this.showShortcuts();
  }

  private showShortcuts(): void {
    if (this.tipTimer) {
      const first = this.tips === null;
      this.tips = loadingTips(this.shortcuts ?? {}, this.contextLost);
      if (first) this.renderTip();
    }
    this.updateShortcutHints();
    this.renderShortcutsPanel();
  }

  // Each control that has a command: its key in the tooltip, in
  // aria-keyshortcuts, and in a description for screen readers. A command
  // with no key (or keys we do not know) gets none of the three.
  private updateShortcutHints(): void {
    const ui = this.playerUI;
    if (!ui) return;
    for (const { command, control } of SHORTCUT_TIPS) {
      const element = ui.querySelector(control) as HTMLElement | null;
      const note = ui.querySelector(`#chatgpt-ra-keys-${command}`) as HTMLElement | null;
      if (!element || !note) continue;
      const keys = this.shortcuts?.[command] ?? '';
      const label = element.getAttribute('aria-label') ?? '';
      const title = keys ? `${label} (${keys})` : label;
      // Play/pause has no tooltip of its own, so it gets one only with a key
      if (keys || element.hasAttribute('title')) {
        if (element.getAttribute('title') !== title) element.setAttribute('title', title);
      }
      if (!keys && control === '.play-pause-button') element.removeAttribute('title');
      const names = shortcutKeys(keys);
      const described = (element.getAttribute('aria-describedby') ?? '').split(/\s+/).filter((id) => id && id !== note.id);
      if (keys) {
        element.setAttribute('aria-keyshortcuts', names.map((name) => ARIA_KEY_NAMES[name] ?? name).join('+'));
        described.push(note.id);
        note.textContent = `${t('pShortcuts', 'Shortcuts')}: ${names.join('+')}`;
      } else {
        element.removeAttribute('aria-keyshortcuts');
        note.textContent = '';
      }
      if (described.length) element.setAttribute('aria-describedby', described.join(' '));
      else element.removeAttribute('aria-describedby');
    }
  }

  private shortcutsOpen(): boolean {
    const panel = this.playerUI?.querySelector('.shortcuts-panel') as HTMLElement | null;
    return !!panel && !panel.hidden;
  }

  // Open or close the Shortcuts list (a plain disclosure under the status
  // line, not a dialog: the player's controls stay usable beside it).
  private setShortcutsOpen(open: boolean): void {
    const ui = this.playerUI;
    const panel = ui?.querySelector('.shortcuts-panel') as HTMLElement | null;
    const entry = ui?.querySelector('.shortcuts-button') as HTMLElement | null;
    if (!ui || !panel || !entry || panel.hidden === !open) return;
    if (!open && panel.contains(document.activeElement)) {
      this.movingFocusIn = true;
      entry.focus({ preventScroll: true }); // never left on a hidden control
      this.movingFocusIn = false;
    }
    panel.hidden = !open;
    entry.setAttribute('aria-expanded', String(open));
    ui.classList.toggle('ra-shortcuts', open);
    if (open) {
      this.expand();
      this.checkContext();
      this.renderShortcutsPanel();
      this.refreshShortcuts(); // the keys as they are now
    } else {
      this.scheduleCollapse();
    }
  }

  // The list: every command with its live key or "Not set", then what works
  // without a shortcut (media keys, the arrow keys inside the player, the
  // sentence click), then the way to change them. All text is set as text.
  private renderShortcutsPanel(): void {
    const ui = this.playerUI;
    const list = ui?.querySelector('.shortcuts-list');
    const note = ui?.querySelector('.shortcuts-note') as HTMLElement | null;
    const change = ui?.querySelector('.shortcuts-change') as HTMLElement | null;
    const entry = ui?.querySelector('.shortcuts-button') as HTMLElement | null;
    if (!ui || !list || !note || !change || !this.shortcutsOpen()) return;

    const keycaps = (keys: string[]): HTMLElement => {
      const caps = document.createElement('span');
      caps.className = 'shortcut-keys';
      for (const name of keys) {
        const kbd = document.createElement('kbd');
        kbd.textContent = name;
        caps.append(kbd);
      }
      return caps;
    };
    // keys: the keycaps; null marks a command with no key assigned.
    // lead: the keycaps come first and the text continues from them
    const row = (label: string, keys: string[] | null, lead = false): HTMLElement => {
      const item = document.createElement('li');
      const name = document.createElement('span');
      name.className = 'shortcut-name';
      name.textContent = label;
      if (!keys) {
        const none = document.createElement('span');
        none.className = 'shortcut-none';
        none.textContent = t('pShortcutNone', 'Not set');
        item.append(name, none);
      } else if (lead) {
        item.className = 'shortcut-lead';
        item.append(keycaps(keys), name);
      } else {
        item.append(name, keycaps(keys));
      }
      return item;
    };
    const rows: HTMLElement[] = [];
    const assigned = this.shortcuts;
    if (assigned) {
      for (const tip of SHORTCUT_TIPS) {
        rows.push(row(shortcutName(tip), assigned[tip.command] ? shortcutKeys(assigned[tip.command]) : null));
      }
    }
    rows.push(row(t('pMediaKeys', 'Media keys work too'), MEDIA_KEYS));
    rows.push(row(forSkipLength(t('pArrowKeys', 'Skip 10 seconds while the player is focused')), ARROW_KEYS));
    if (loadPrefs().followAlong) {
      rows.push(row(t('pSeekTip', '+ click a sentence to play from there'), [isMacPlatform() ? 'Option' : 'Alt'], true));
    }
    list.replaceChildren(...rows);

    // Where the settings action cannot work, say what does instead
    const noteText = this.contextLost
      ? t('pReloadForShortcuts', 'Reload this page to use shortcuts')
      : assigned === null || this.settingsUnavailable
        ? t('pShortcutsWhere', "You can change shortcuts in your browser's extension settings.")
        : '';
    if (note.textContent !== noteText) note.textContent = noteText;
    note.hidden = !noteText;
    const canChange = !noteText;
    if (!canChange && document.activeElement === change) {
      this.movingFocusIn = true;
      entry?.focus({ preventScroll: true });
      this.movingFocusIn = false;
    }
    change.hidden = !canChange;
  }

  // "Change shortcuts": the browser's own settings page, opened by the
  // service worker (a page cannot open chrome:// itself). One request per
  // press; where the browser has no such page the list says where to look.
  private openShortcutSettings(): void {
    // The worker answers within milliseconds, so the second click of a double
    // click arrives after it: a short quiet time keeps that to one tab
    if (this.openingSettings || Date.now() - this.settingsAskedAt < SETTINGS_REPEAT_MS) return;
    this.checkContext();
    if (this.contextLost) return;
    this.openingSettings = true;
    this.settingsAskedAt = Date.now();
    void this.askWorker({ type: 'open-shortcut-settings' }).then((opened) => {
      this.openingSettings = false;
      this.checkContext();
      if (this.contextLost || opened === true) return;
      this.settingsUnavailable = true;
      this.renderShortcutsPanel();
    });
  }

  private stopTips(): void {
    if (this.tipTimer) clearInterval(this.tipTimer);
    this.tipTimer = null;
  }

  private rotateTip(): void {
    this.checkContext(); // an update may have cut this page off since it opened
    const tip = this.playerUI?.querySelector('.tip') as HTMLElement | null;
    // Keep a one-time coach mark (RT-72) up for one rotation before resuming
    if (this.holdTip) {
      this.holdTip = false;
      return;
    }
    // Hold still while the user is pointing at or using the player
    if (!tip || !this.tips || document.hidden || this.playerUI?.matches(':hover, :focus-within')) return;
    if (this.notice) return; // a status ("Buffering…") is up in the tip's place
    tip.classList.add('tip-out');
    setTimeout(() => {
      this.renderTip();
      tip.classList.remove('tip-out');
      tip.classList.add('tip-in');
      void tip.offsetWidth; // apply the start position before animating from it
      tip.classList.remove('tip-in');
    }, TIP_FADE_MS);
  }

  private renderTip(): void {
    const tip = this.playerUI?.querySelector('.tip') as HTMLElement | null;
    if (!tip || !this.tips || this.holdTip || this.notice) return; // don't clobber the coach mark or a status
    const tips = this.seekMap ? this.tips : this.tips.filter((tip) => !tip.seek);
    if (!tips.length) return;
    const { keys, label } = tips[this.tipIndex++ % tips.length];
    this.writeTip(tip, keys, label);
  }

  // Render one tip: the keycaps (if any), then the label text
  private writeTip(tip: HTMLElement, keys: string[], label: string): void {
    const text = document.createElement('span');
    text.textContent = label;
    if (!keys.length) {
      tip.replaceChildren(text);
      return;
    }
    const keycaps = document.createElement('span');
    keycaps.className = 'tip-keys';
    for (const name of keys) {
      const kbd = document.createElement('kbd');
      kbd.textContent = name;
      keycaps.append(kbd);
    }
    tip.replaceChildren(keycaps, text);
  }

  // Follow along just became available for this clip (RT-72): surface the
  // Alt/Option+click tip right away instead of waiting for the rotation, and
  // the very first time ever, a subtle one-line coach mark. Runs once per clip,
  // so a remount rebuild doesn't repeat it.
  private onSeekMapAvailable(): void {
    if (this.seekMapAnnounced) return;
    this.seekMapAnnounced = true;
    if (!this.coachShown()) {
      // Mark it shown only once it was actually on screen, so a coach that the
      // player was too folded/hidden to show is tried again on a later clip.
      if (this.showFollowCoach()) this.markCoachShown();
      return;
    }
    this.renderSeekTip();
  }

  private renderSeekTip(): void {
    const tip = this.playerUI?.querySelector('.tip') as HTMLElement | null;
    if (!tip || this.holdTip || this.notice) return; // don't clobber a coach mark or a status
    this.writeTip(tip, [isMacPlatform() ? 'Option' : 'Alt'], t('pSeekTip', '+ click a sentence to play from there'));
  }

  // A one-line coach mark in the existing tip area (no modal). Unfolds the
  // player and holds it open for one tip interval so it is actually seen;
  // returns whether it was shown on screen (RT-72).
  private showFollowCoach(): boolean {
    const tip = this.playerUI?.querySelector('.tip') as HTMLElement | null;
    if (!tip || !this.playerUI || this.notice) return false; // a status is up: try on a later clip
    this.expand(); // full size (not mini) and cancel any pending fold
    const onScreen =
      this.playerUI.classList.contains('visible') && !this.playerUI.classList.contains('mini') && !document.hidden;
    if (!onScreen) {
      // expand() cancelled the pending fold; a hidden/closed tab would otherwise
      // be left unfolded forever. Reschedule the fold and report "not shown" so
      // the coach is retried on a later clip (C1).
      this.scheduleCollapse();
      return false;
    }
    this.writeTip(tip, [], t('pFollowCoach', 'New: the sentence being read is highlighted and the page scrolls to follow it as you listen.'));
    this.holdTip = true;
    this.tipHoldUntil = Date.now() + TIP_INTERVAL_MS; // keep it unfolded one interval
    this.scheduleCollapse();
    return true;
  }

  private coachShown(): boolean {
    try {
      return (JSON.parse(localStorage.getItem(COACH_STORAGE_KEY) || '{}') as { follow?: boolean }).follow === true;
    } catch {
      return false;
    }
  }

  private markCoachShown(): void {
    try {
      const state = JSON.parse(localStorage.getItem(COACH_STORAGE_KEY) || '{}') as { follow?: boolean };
      state.follow = true;
      localStorage.setItem(COACH_STORAGE_KEY, JSON.stringify(state));
    } catch {
      // unavailable (private mode, blocked): the coach may show again next time
    }
  }

  // The toggles show the stored settings (another tab may have changed them)
  private syncContinuousButton(): void {
    const prefs = loadPrefs();
    this.playerUI?.querySelector('.continuous-button')?.setAttribute('aria-pressed', String(prefs.continuous));
    this.playerUI?.querySelector('.follow-button')?.setAttribute('aria-pressed', String(prefs.followAlong));
    this.refreshFollowButton();
    this.syncSkipLength(prefs.skip);
  }

  // Everything that names the skip length: the number on the two buttons, their
  // labels and tooltips, the choice in the speed menu, the tips and the list
  private syncSkipLength(seconds: number): void {
    const ui = this.playerUI;
    if (!ui || ui.dataset.skip === String(seconds)) return;
    ui.dataset.skip = String(seconds);
    for (const tip of SHORTCUT_TIPS) {
      if (!tip.skip) continue;
      const button = ui.querySelector(tip.control);
      const label = shortcutName(tip);
      button?.setAttribute('aria-label', label);
      button?.setAttribute('title', label);
      const number = button?.querySelector('text');
      if (number) number.textContent = String(seconds);
    }
    for (const option of ui.querySelectorAll<HTMLElement>('.skip-option')) {
      const chosen = option.dataset.skip === String(seconds);
      option.setAttribute('aria-checked', String(chosen));
      option.tabIndex = chosen ? 0 : -1;
    }
    this.showShortcuts();
    if (this.tips && this.tipIndex > 0) {
      this.tipIndex--; // the tip on show may name the old length: write it again
      this.renderTip();
    }
  }

  private setSkipLength(seconds: number): void {
    this.rememberPrefs({ skip: seconds });
    this.syncSkipLength(seconds);
  }

  // Which Follow-along state the button should show now (RT-84). aria-pressed
  // always reflects the stored preference; this drives the visual state and the
  // title/status, so the user can tell "on and working" from "on but this clip
  // has no highlight".
  private followState(): 'off' | 'active' | 'loading' | 'unavailable' {
    if (!loadPrefs().followAlong) return 'off';
    const audio = this.audioPlayer;
    // Follow along while streaming (behind the flag): the aligner, not the mere
    // presence of a (provisional) map, decides the button state (design F).
    if (audio && isStreaming(audio) && streamFollowEnabled()) {
      if (this.approximate() || this.streamRefused) return 'unavailable';
      if (this.streamAligner && this.streamAligner.status === 'tracking' && !this.streamUnsynced) return 'active';
      return 'loading'; // acquiring the pace, lost (waiting for final), or reply not found yet
    }
    if (this.seekMap) return 'active';
    if (this.approximate()) return 'unavailable'; // Blob-path timeline (RT-89)
    if (!audio || isStreaming(audio) || this.currentState.isLoading) return 'loading';
    // Loaded but PAUSES hasn't arrived yet: wait briefly, then give up (RT-84),
    // so a clip whose pauses never come doesn't sit on "loading" forever.
    if (!this.pausesKnown && this.loadedAt && Date.now() - this.loadedAt < PAUSES_WAIT_MS) return 'loading';
    // Still no map. If the reply is wanted on *this* page it is a remount still
    // settling (keep "loading"). If it is wanted on another conversation (a chat
    // switch away), or not wanted at all (no usable pauses / code/table/math /
    // number-heavy), it is unavailable here — never "Available once the audio
    // has loaded", which the loaded-but-away case would otherwise show (C4).
    return this.seekMapWanted && this.seekMapWanted.page === location.pathname ? 'loading' : 'unavailable';
  }

  // Reflect the Follow-along state on the button (RT-84). aria-label stays the
  // stable base string; the state note goes only to the title and a separate
  // screen-reader status element (aria-describedby), so it isn't read twice.
  // Idempotent via followButtonState, so the poll can call it every tick.
  private refreshFollowButton(): void {
    const button = this.playerUI?.querySelector('.follow-button') as HTMLElement | null;
    if (!button) return;
    const state = this.followState();
    let note = '';
    if (state === 'loading') {
      // While the clip streams in, the "loading" state is really "getting in
      // sync with the voice" (design F) — flag-off users never reach here.
      const syncing = !!this.audioPlayer && isStreaming(this.audioPlayer) && streamFollowEnabled();
      note = syncing
        ? t('pFollowSyncing', 'Getting in sync with the voice')
        : t('pFollowNotLoaded', 'Available once the audio has loaded');
    } else if (state === 'unavailable') note = t('pFollowUnavailable', 'Not available for this reply');
    const signature = `${state}|${note}`;
    if (signature === this.followButtonState) return; // unchanged: don't churn the DOM
    this.followButtonState = signature;
    button.dataset.state = state;
    const base = t('pFollow', 'Follow along: highlight and scroll to the sentence being read, $1+click a sentence to jump to it', [
      isMacPlatform() ? 'Option' : 'Alt',
    ]);
    button.setAttribute('aria-label', base);
    button.setAttribute('title', note ? `${base} — ${note}` : base);
    const status = this.playerUI?.querySelector('#chatgpt-ra-follow-status') as HTMLElement | null;
    if (status && status.textContent !== note) status.textContent = note;
  }

  // Follow along on/off: off removes the highlight and Alt+click seeking
  private setFollowAlong(on: boolean): void {
    this.rememberPrefs({ followAlong: on });
    this.syncContinuousButton();
    if (on) {
      this.streamRefused = false; // re-evaluate the streaming gates for this clip
      this.lastStreamProbeAt = 0; // don't let the probe throttle delay the rebuild
      this.lastStreamSolveAt = 0;
      this.lastStreamUsablePauses = 0;
      this.buildSeekMap();
      this.pumpStreamFollow(); // if a clip is streaming in, start the aligner now
    } else {
      this.seekMap = null;
      this.seekMapWanted = null;
      this.clearStreamFollow();
      this.clearSentenceHighlight();
      this.resetAutoScroll();
    }
    this.refreshFollowButton();
  }

  // Clear all auto-scroll state (a new clip, Follow off, or Stop): no hold, no
  // suspension, no in-flight scroll, no chip.
  private resetAutoScroll(): void {
    this.autoScrollSuspendedUntil = 0;
    this.autoScrollHeld = false;
    this.scrolledBeforeMap = false;
    this.currentScroller = null;
    this.scrollPointerDown = false;
    this.lastScrollHeight = 0;
    this.scrollHeightGrewAt = 0;
    this.lastPreviousPressAt = 0;
    this.readingPlace = null;
    this.replyGoneAt = 0;
    this.returning = null;
    this.clearAutoScrollInFlight();
    this.setBackToReading(false);
  }

  // Remember the last page button clicked (capture phase, before ChatGPT acts),
  // so a read-aloud request can be traced to the button that started it
  private trackReadAloudClicks(): void {
    document.addEventListener(
      'click',
      (event) => {
        const target = event.target as Element | null;
        if (target?.closest?.('#custom-chatgpt-audio-player')) return;
        // The user pressed ChatGPT's own Stop (either layout): mark the current
        // generation cycle user-stopped, so the partial reply it leaves is never
        // auto-read (A8).
        if (target && this.isStopControl(target)) {
          this.userStopped = true;
          // The partial reply being stopped is among the ids on the page now; a
          // reply regenerated after this click is not, so it is still read.
          this.userStoppedIds = new Set<string>();
          for (const holder of document.querySelectorAll(MESSAGE_ID_SELECTOR)) {
            const id = messageIdOf(holder)?.value;
            if (id) this.userStoppedIds.add(id);
          }
        }
        const previous = this.lastClicked;
        this.lastClicked = null; // any other click is not a source
        const now = Date.now();
        const item = target?.closest?.('[role="menuitem"]') as HTMLElement | null;
        if (item) {
          // Read aloud inside a menu: the source is the button that opened it
          const itemLabel = item.getAttribute('aria-label') || item.textContent?.trim();
          if (itemLabel && previous && !previous.menuItemLabel && now - previous.at < MENU_CLICK_WINDOW_MS) {
            this.lastClicked = { ...previous, menuItemLabel: itemLabel, at: now };
          }
          return;
        }
        const button = target?.closest?.('button[aria-label]') as HTMLButtonElement | null;
        const label = button?.getAttribute('aria-label');
        if (!button || !label) return;
        const messageId = messageIdOf(replyForButton(button));
        // A different labelled button clicked moments ago in this same message
        // (e.g. Read aloud then Copy): which one will start the read-aloud is
        // ambiguous, so don't let its label be remembered as Read aloud.
        const ambiguous =
          !!previous &&
          previous.button !== button &&
          !previous.menuItemLabel &&
          now - previous.at < CLICK_TO_REQUEST_MS &&
          !!messageId &&
          previous.messageId?.value === messageId.value;
        this.lastClicked = {
          button,
          label,
          index: this.buttonsLabelled(label).indexOf(button),
          at: now,
          page: location.pathname,
          messageId,
          ambiguous,
        };
      },
      { capture: true, passive: true },
    );
  }

  // Autoplay, at a clip's end: when the next reply is not in the page, or its
  // buttons are not drawn, look for it as Next reply does. Returns whether a
  // search was started; done hears whether it started a reply. Not while the
  // page is hidden (ChatGPT draws nothing then) or ChatGPT is writing (the new
  // reply has its own way in, the queue).
  private searchNextReply(audio: HTMLAudioElement, done: (started: boolean) => void): boolean {
    if (!loadPrefs().continuous || document.hidden || this.chatGptGenerating()) return false;
    const beside = this.lookBeside(1);
    if (!beside || (beside.button && !beside.buttonless) || !this.mayHaveReply(1)) return false;
    return this.startReplySearch(1, (button) => {
      if (this.audioPlayer !== audio || !audio.ended) return; // played again meanwhile
      const go = button !== null && loadPrefs().continuous;
      if (go) this.advanceTo(button);
      done(go);
    });
  }

  // The next reply cannot be looked for now, and pressing whatever button is
  // drawn could skip it: the page is hidden, or ChatGPT is writing further
  // down. (The reply being written is not meant: the queue reads that one.)
  private nextReplyOutOfReach(): boolean {
    if (!loadPrefs().continuous) return false;
    const beside = this.lookBeside(1);
    if (!beside || (beside.button && !beside.buttonless)) return false;
    // One reply can be several messages (thinking, tools), with the button under
    // the last: an undrawn message with no prompt before the button is a part of
    // that same reply, so pressing it skips nothing
    if (beside.button && beside.buttonless && !this.promptBetween(beside.buttonless, beside.button)) return false;
    if (this.chatGptGenerating()) {
      const last = [...document.querySelectorAll(MESSAGE_ID_SELECTOR)].filter((element) => !inHiddenPart(element)).pop();
      return !!beside.buttonless && beside.buttonless !== last;
    }
    return document.hidden && this.mayHaveReply(1);
  }

  private promptBetween(before: Element, after: Element): boolean {
    return [...document.querySelectorAll(USER_MESSAGE_SELECTOR)].some(
      (prompt) =>
        !!(before.compareDocumentPosition(prompt) & Node.DOCUMENT_POSITION_FOLLOWING) &&
        !!(after.compareDocumentPosition(prompt) & Node.DOCUMENT_POSITION_PRECEDING),
    );
  }

  // Autoplay goes on (goOn) once the next reply can be looked for, unless the
  // clip was closed or played again meanwhile. Other tabs may read until then,
  // and this one does not start over them: it takes the lock first. When it was
  // another tab's clip being paused that freed the lock, it closes instead (a
  // pause must not make another tab speak, RT-132).
  private waitForPage(stillEnded: () => boolean, goOn: () => void): void {
    this.freeAutoReadLock();
    this.openTabsChannel();
    this.stopWaitingForPage();
    this.pauseHeard = false;
    let otherPlayed = false;
    let asking = false;
    const timer = window.setInterval(() => {
      if (asking) return;
      if (!stillEnded()) return this.stopWaitingForPage();
      if (this.nextReplyOutOfReach()) return;
      asking = true;
      void this.takeAutoReadLock().then((free) => {
        asking = false;
        if (this.pageTimer !== timer) return this.freeAutoReadLock();
        if (!free) {
          if (!otherPlayed) this.pauseHeard = false; // only a pause since then counts
          otherPlayed = true;
          return;
        }
        this.stopWaitingForPage();
        if (!stillEnded()) return;
        if (otherPlayed && this.pauseHeard) this.stopAudio(true, true);
        else goOn();
      });
    }, 1000);
    this.pageTimer = timer;
  }

  private stopWaitingForPage(): void {
    if (this.pageTimer !== null) clearInterval(this.pageTimer);
    this.pageTimer = null;
  }

  // Hold the lock for the clip about to start. False when another tab has it.
  private takeAutoReadLock(): Promise<boolean> {
    const locks = (navigator as unknown as { locks?: AutoReadLockManager }).locks;
    if (!locks?.request || this.releaseAutoReadLock) return Promise.resolve(true);
    return new Promise((answer) => {
      let held = false;
      locks
        .request(AUTOREAD_LOCK, { ifAvailable: true }, (lock) => {
          answer(!!lock);
          if (!lock) return undefined;
          held = true;
          this.autoReadPausedSince = 0;
          return new Promise<void>((resolve) => {
            this.releaseAutoReadLock = resolve;
          });
        })
        .then(() => {
          if (held) this.tellTabsFree();
        })
        .catch(() => answer(true)); // lock errors: behave as if no lock API
    });
  }

  // Clicks the next reply after the one that started this clip (same label, next
  // in document order): the ended chain's "keep reading". Returns whether one
  // was clicked.
  private playNextReply(): boolean {
    const source = this.currentSource;
    // Only in the conversation it started in: after a chat switch the audio
    // keeps playing, but Autoplay must not start replies of another chat
    if (!source || source.page !== location.pathname) return false;
    // ChatGPT may have re-rendered the button: go by the reply's message, and
    // only without one by position, which shifts when ChatGPT takes older
    // replies off the page (RT-125)
    const beside = source.messageId ? this.lookBeside(1) : null;
    const same = this.buttonsLabelled(source.label);
    const from = source.button.isConnected
      ? source.button
      : same.find((button) => source.messageId && messageIdOf(replyForButton(button))?.value === source.messageId.value);
    const next = beside?.from
      ? beside.button
      : from
        ? same.find((button) => from.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING)
        : source.index >= 0 && !source.messageId
          ? same[source.index + 1]
          : undefined;
    if (!next) return false;
    this.advanceTo(next);
    return true;
  }

  // Autoplay's click on the next reply
  private advanceTo(next: HTMLElement): void {
    // The reply this chain advances to must not also be auto-started by the
    // new-reply watch. If it is the reply we had queued, the chain reached it in
    // page order (owner 2026-12-07), so drop the queue to avoid a second read.
    const nextId = messageIdOf(replyForButton(next));
    if (nextId) {
      this.seenReplies.add(nextId.value);
      this.unqueue(nextId.value);
    }
    this.startReadAloudOn(next, this.currentSource?.menuItemLabel); // scrolls it into view: the reply being read should be visible
  }

  // What the page shows of the reply before or after the one being read.
  // ChatGPT keeps only the turns near the view in the page, and draws the
  // buttons under a reply only when that spot is near the view (seen
  // 2026-12-28), so the neighbour's Read aloud is often not there to press.
  // button: the nearest Read aloud on that side. buttonless: a reply nearer
  // than that whose buttons are not drawn; the button is then not the
  // neighbour's. from: the reply being read, if it is in the page; its own
  // button carries another label while it is read, so it is found by message.
  // A reply whose end is in view and still has no button simply has none.
  // search: a search under way. It keeps its own list of those (without), as
  // ChatGPT takes a moment to draw them; and once it has gone beyond the reply
  // being read (past), whatever is in the page counts as on that side.
  private lookBeside(
    direction: -1 | 1,
    search: { past: boolean; without: Set<string> } | null = null,
  ): { from: Element | null; button: HTMLElement | null; buttonless: Element | null } | null {
    const source = this.currentSource;
    if (!source || source.ambiguous || source.page !== location.pathname) return null;
    const id = source.messageId?.value;
    const from = (source.messageId && findReplyById(source.messageId)) ?? (source.button.isConnected ? source.button : null);
    const nothing = { from, button: null, buttonless: null };
    if (!from && !search?.past) return nothing;
    const side = direction < 0 ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING;
    const beyond = (element: Element): boolean =>
      (!from || !!(from.compareDocumentPosition(element) & side)) && !from?.contains(element);
    const nearest = <T>(list: T[]): T | null => (direction < 0 ? list[list.length - 1] : list[0]) ?? null;
    const buttons = this.buttonsLabelled(source.label).filter(
      (button) => beyond(button) && (!id || messageIdOf(replyForButton(button))?.value !== id),
    );
    const button = nearest(buttons);
    const drawn = new Set(buttons.map((b) => messageIdOf(replyForButton(b))?.value));
    const buttonless = nearest(
      [...document.querySelectorAll(MESSAGE_ID_SELECTOR)].filter((holder) => {
        const value = messageIdOf(holder)?.value;
        if (!value || value === id || drawn.has(value) || !beyond(holder) || inHiddenPart(holder)) return false;
        if (search ? search.without.has(value) : !this.endOutOfView(holder)) return false;
        return !holder.closest(USER_MESSAGE_SELECTOR) && !holder.querySelector(USER_MESSAGE_SELECTOR);
      }),
    );
    const nearer = buttonless && (!button || !!(buttonless.compareDocumentPosition(button) & side));
    return { from, button, buttonless: nearer ? buttonless : null };
  }

  private endOutOfView(element: Element): boolean {
    const scroller = this.scrollContainerFor(element);
    if (!scroller) return false;
    const end = element.getBoundingClientRect().bottom;
    const view = scroller.getBoundingClientRect();
    return end > view.bottom || end < view.top;
  }

  // Previous / Next reply, pressed by the user: press that reply's own Read
  // aloud, as the user would. Not an Autoplay start, so it plays at once
  // whatever other tabs do, and Autoplay goes on from there.
  // A second press before ChatGPT has asked for the first one's audio (a double
  // click, or a menu still opening) is ignored: it would press the same reply.
  private goToReply(direction: -1 | 1): void {
    if (Date.now() - this.replyPressedAt < 1000) return;
    if (this.replySearch?.direction === direction) return; // on its way
    this.endReplySearch();
    const beside = this.lookBeside(direction);
    if (!beside) return this.updateReplyButtons();
    if (beside.button && !beside.buttonless) return this.pressReply(beside.button);
    this.startReplySearch(direction);
  }

  // Scroll to a reply's button before pressing it. Smoothly only when it is
  // near: a long glide would still be moving when the clip starts, and then
  // reads as the user scrolling, which puts Follow along on hold.
  private bringIntoView(button: HTMLElement): void {
    const { top, bottom } = button.getBoundingClientRect();
    const near = top > -window.innerHeight / 4 && bottom < window.innerHeight * 1.25;
    if (!near) this.jumpedUntil = Date.now() + 150; // its scroll event comes a frame later
    button.scrollIntoView?.({ block: 'nearest', behavior: near && !this.reducedMotion() ? 'smooth' : 'instant' });
  }

  private pressReply(button: HTMLElement): void {
    const menuItemLabel = this.currentSource?.menuItemLabel;
    this.endReplySearch();
    this.cancelRetry();
    this.replyPressedAt = Date.now();
    const id = messageIdOf(replyForButton(button))?.value;
    if (id) this.unqueue(id); // read now, not again later
    this.bringIntoView(button);
    button.click();
    if (menuItemLabel) this.clickMenuItem(menuItemLabel);
  }

  // The neighbour's Read aloud is not in the page: scroll to where it belongs
  // so ChatGPT draws it, then press it. The clip plays on meanwhile. The user
  // scrolling ends the search, and one that finds nothing (the first or last
  // reply) puts the page back where it was.
  private startReplySearch(direction: -1 | 1, done: ((button: HTMLElement | null) => void) | null = null): boolean {
    const from = this.lookBeside(direction)?.from;
    const scroller = (from && this.scrollContainerFor(from)) ?? this.readingPlace?.scroller;
    // A hidden page draws nothing, however far it is scrolled
    if (!scroller?.isConnected || document.hidden) {
      this.updateReplyButtons();
      return false;
    }
    this.returning = null;
    this.replySearch = {
      direction,
      scroller,
      origin: scroller.scrollTop,
      place: this.readingPlace?.scroller === scroller ? this.readingPlace.top : scroller.scrollTop,
      past: false,
      without: new Set(),
      done,
      hops: 0,
      stuck: 0,
      nextAt: 0,
      deadline: Date.now() + REPLY_SEARCH_MS,
      timer: window.setInterval(() => this.stepReplySearch(), 100),
    };
    this.stepReplySearch();
    return true;
  }

  // The search is over: button, or null when it found none or was given up
  private finishReplySearch(button: HTMLElement | null): void {
    const done = this.replySearch?.done;
    this.endReplySearch();
    if (done) done(button);
    else if (button) this.pressReply(button);
    this.updateReplyButtons();
  }

  // Drop it silently: another clip, Close, or another press took over
  private endReplySearch(): void {
    if (this.replySearch) clearInterval(this.replySearch.timer);
    this.replySearch = null;
  }

  private stepReplySearch(): void {
    const search = this.replySearch;
    if (!search) return;
    const { direction, scroller } = search;
    const beside = this.lookBeside(direction, search);
    if (!beside || !scroller.isConnected || document.hidden) return this.finishReplySearch(null);
    if (beside.button && !beside.buttonless) return this.finishReplySearch(beside.button);
    const now = Date.now();
    if (now < search.nextAt) return;
    if (now > search.deadline || search.stuck >= 3) {
      this.jumpTo(scroller, search.origin);
      this.replyEnd = direction; // nothing there: dim it for this clip
      return this.finishReplySearch(null);
    }
    search.nextAt = now + RETURN_HOP_MS;
    const view = scroller.getBoundingClientRect();
    const height = scroller.clientHeight;
    let target: number;
    if (beside.buttonless) {
      // Its buttons are under it. Going there can take the reply being read
      // off the page.
      search.past = true;
      target = scroller.scrollTop + beside.buttonless.getBoundingClientRect().bottom - (view.top + height * 0.6);
    } else if (beside.from && !search.past) {
      const rect = beside.from.getBoundingClientRect();
      const edge = direction > 0 ? rect.bottom - height * 0.4 : rect.top - height * 0.6;
      target = scroller.scrollTop + edge - view.top;
    } else if (search.past) {
      target = scroller.scrollTop + direction * height * RETURN_HOP_VIEWS;
    } else {
      // The reply being read is off the page too: look for it around the place
      // it was last seen, as Back to reading does
      const step = Math.ceil(search.hops / 2) * (search.hops % 2 ? -1 : 1);
      search.hops++;
      target = search.place + step * height * RETURN_HOP_VIEWS;
      return this.jumpTo(scroller, target);
    }
    const before = scroller.scrollTop;
    this.jumpTo(scroller, target);
    if (Math.abs(scroller.scrollTop - before) >= 8) {
      search.stuck = 0;
      return;
    }
    // In place, and still not drawn: go on past the reply, a screen at a time
    // (a long question can lie between), until the page ends
    if (!beside.buttonless && !search.past) {
      search.past = true;
      return;
    }
    search.stuck++;
    if (!beside.buttonless || search.stuck < 2) return;
    // Its end has been in view long enough: it has no Read aloud. Pass it.
    search.without.add(messageIdOf(beside.buttonless)!.value);
    search.stuck = 0;
  }

  // Dim Previous / Next when there is no reply on that side: its edge is in
  // view with nothing beyond it, or a search found none. They stay focusable,
  // and a press looks again, so a stale state never blocks one.
  private updateReplyButtons(): void {
    for (const [selector, direction] of [['.reply-previous', -1], ['.reply-next', 1]] as const) {
      this.playerUI?.querySelector(selector)?.setAttribute('aria-disabled', String(!this.mayHaveReply(direction)));
    }
  }

  private mayHaveReply(direction: -1 | 1): boolean {
    const beside = this.lookBeside(direction);
    if (!beside) return false;
    if (beside.button || beside.buttonless) return true;
    if (this.replyEnd === direction) return false;
    const scroller = beside.from ? this.scrollContainerFor(beside.from) : this.readingPlace?.scroller;
    if (!scroller?.isConnected) return false;
    if (!beside.from) return true;
    const rect = beside.from.getBoundingClientRect();
    const view = scroller.getBoundingClientRect();
    return direction > 0 ? rect.bottom > view.bottom : rect.top < view.top;
  }

  // Click ChatGPT's own Read aloud for a reply — the same programmatic click
  // Autoplay has always used (no preventDefault, no change to ChatGPT's DOM).
  // Marks the clip auto-started (so it never steals focus and isn't counted for
  // the rating) and opens the "More actions" menu item when Read aloud lives
  // there.
  //   scroll — keep the reply in view (the ended chain). Off for a new-reply
  //   start, which must never yank the page while the user may be typing (M3).
  // The ended chain recovers from a click that starts nothing via the `ended`
  // handler's own timeout; the idle new-reply start arms armAdvanceTimeout().
  private startReadAloudOn(button: HTMLElement, menuItemLabel?: string, scroll = true): void {
    const priorEditable = this.activeEditable(); // usually the composer
    if (scroll) this.bringIntoView(button);
    this.autoAdvancing = true;
    button.click();
    // Clicking the button (or opening its menu, or the menu item) can move focus
    // out of the composer; hand it back so an automatic read never interrupts
    // typing (RT-82). Restore only while focus is somewhere we moved it (the
    // trigger, the menu, or body), never if the user has since focused something
    // themselves.
    const restore = (): void => {
      if (!priorEditable?.isConnected) return;
      const active = document.activeElement as HTMLElement | null;
      const ours =
        !active ||
        active === document.body ||
        active === button ||
        active.getAttribute?.('role') === 'menuitem' ||
        !!active.closest?.('[role="menu"]');
      if (ours) priorEditable.focus({ preventScroll: true });
    };
    // Restore now and on the next two animation frames. The menu path clicks its
    // item on a later poll, and the menu can return focus to its trigger a frame
    // after that — so run the frame chain from the item-click callback too, not
    // only from this (earlier) trigger click (RT-82).
    const restoreFrames = (): void => {
      if (!priorEditable) return;
      const raf = window.requestAnimationFrame?.bind(window) ?? ((cb: FrameRequestCallback) => window.setTimeout(cb, 16));
      raf(() => {
        restore();
        raf(() => restore());
      });
    };
    restore();
    restoreFrames();
    if (menuItemLabel) {
      this.clickMenuItem(menuItemLabel, 20, () => {
        restore();
        restoreFrames();
      });
    }
  }

  // The focused element, if it is a text field the user may be typing in.
  private activeEditable(): HTMLElement | null {
    const active = document.activeElement as HTMLElement | null;
    const editable =
      active?.isContentEditable ||
      active?.matches?.('input, textarea, [contenteditable]:not([contenteditable="false"])');
    return editable ? active : null;
  }

  // Buttons with this label in the open chat (outside the player), in document
  // order. Chats ChatGPT keeps hidden are left out (RT-161); a button that is
  // itself hidden, in a reply that is shown (a hover toolbar), still counts.
  private buttonsLabelled(label: string): HTMLElement[] {
    return [...document.querySelectorAll<HTMLElement>('button[aria-label]')].filter(
      (button) =>
        button.getAttribute('aria-label') === label &&
        !button.closest('#custom-chatgpt-audio-player') &&
        (!inHiddenPart(button) || !inHiddenPart(replyForButton(button) ?? button)),
    );
  }

  // Waits briefly for the menu the click opened, then clicks the item with
  // this label. If it never shows, the advance times out and recovers.
  // Close or Stop in the meantime cancels it (RT-113): the item is then not
  // clicked, and the menu our click opened is closed once it shows.
  private clickMenuItem(label: string, triesLeft = 20, onClicked?: () => void, run = ++this.menuClickRun): void {
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (el) => (el.getAttribute('aria-label') || el.textContent?.trim()) === label,
    );
    if (item && run <= this.menuClicksCancelled) {
      this.closeOpenMenu();
    } else if (item) {
      item.click();
      onClicked?.(); // restore composer focus after the menu item takes it (RT-82)
    } else if (triesLeft > 0) {
      setTimeout(() => this.clickMenuItem(label, triesLeft - 1, onClicked, run), 50);
    }
  }

  // The user closed the player, or stopped the read-aloud: an Autoplay menu
  // click still waiting for its item must not start playback afterwards (RT-113)
  private cancelMenuClick(): void {
    this.menuClicksCancelled = this.menuClickRun;
  }

  // After an auto-start click ChatGPT should fire a synthesize request almost at
  // once (SYNTHESIZE_REQUEST_INTERCEPTED clears this timer). If none comes, the
  // button did nothing: unwedge the chain, release the cross-tab lock, close a
  // menu we opened (Escape to the menu, never the composer), and warn. One
  // miss can be a slow page; after two in a row ChatGPT has changed the button,
  // so the stale label is forgotten and we stop clicking the wrong one (RT-114).
  private armAdvanceTimeout(): void {
    this.clearAdvanceTimeout();
    this.advanceTimer = window.setTimeout(() => {
      this.advanceTimer = null;
      if (!this.autoAdvancing || this.pendingRequestId) return; // a request did arrive
      // Only close a menu when this auto-start opened one (the menu path). A
      // direct-path click opens no menu, so never Escape the user's own menu.
      if (this.readAloudSignature?.menuItemLabel) this.closeOpenMenu();
      if (++this.missedAutoStarts >= MISSED_STARTS_TO_FORGET) {
        this.missedAutoStarts = 0;
        this.forgetReadAloudSignature();
      }
      warn('Autoplay: the reply did not start (ChatGPT may have changed its Read aloud button)');
      this.afterFailure();
    }, ADVANCE_TIMEOUT_MS);
  }

  private clearAdvanceTimeout(): void {
    if (this.advanceTimer !== null) {
      clearTimeout(this.advanceTimer);
      this.advanceTimer = null;
    }
  }

  // Close a "More actions" menu we opened, sending Escape to the menu itself
  // (not the composer), so a click that started nothing can't leave it hanging.
  private closeOpenMenu(): void {
    const item = document.querySelector('[role="menuitem"]');
    const menu = (item?.closest('[role="menu"]') as HTMLElement | null) ?? (item?.parentElement as HTMLElement | null);
    const escape = 'Escape'; // via a variable so it isn't read as a locale string key by the catalogue test
    menu?.dispatchEvent(new KeyboardEvent('keydown', { key: escape, bubbles: true }));
  }

  // Continuous listening clicked the next reply and nothing started
  private advanceFailed(boundAudio: HTMLAudioElement): void {
    warn('Autoplay: the next reply did not start (ChatGPT may have changed its Read aloud button)');
    this.handleAudioError(t('pContinuousStopped', "Couldn't start the next reply. Autoplay stopped."));
    this.afterFailure();
    setTimeout(() => {
      if (this.audioPlayer === boundAudio && boundAudio.ended) this.stopAudio(true, true);
    }, NOTICE_MS);
  }

  private setContinuous(on: boolean): void {
    this.rememberPrefs({ continuous: on });
    this.syncContinuousButton();
    // Autoplay on also means "read new replies as they arrive": watch while on,
    // and disconnect the observer when off (no work when the feature is off).
    if (on) this.startNewReplyWatch();
    else this.stopNewReplyWatch();
  }

  // ---- Autoplay: read a brand-new reply once ChatGPT finishes generating ----

  // Begin watching this conversation for a brand-new reply. Everything already
  // present is pre-existing. A read happens only on positive evidence that a
  // generation just finished (generationSeen) — never merely because a node
  // appeared — so load-time hydration, lazy mounts and branch switches, which
  // involve no generation, are ignored.
  private startNewReplyWatch(): void {
    this.readAloudSignature = this.readAloudSignature ?? loadReadAloudSignature();
    // Autoplay is on now, so the remembered label may be persisted (privacy.md).
    if (this.readAloudSignature) saveReadAloudSignature(this.readAloudSignature);
    this.resetConversation(location.pathname);
    if (this.newReplyObserver) return; // already watching
    // Observe document.body: ChatGPT replaces its <main>/thread containers
    // across SPA navigations, so an observer bound to one of those would detach
    // and miss both new replies and the chat switch itself. Mutations wholly
    // inside our own player are ignored (onThreadMutations), so the broad scope
    // costs almost nothing, and the real work runs once per quiet period.
    this.newReplyObserver = new MutationObserver((records) => this.onThreadMutations(records));
    this.newReplyObserver.observe(document.body, { childList: true, subtree: true, characterData: true });
  }

  private stopNewReplyWatch(): void {
    this.newReplyObserver?.disconnect();
    this.newReplyObserver = null;
    if (this.newReplySettleTimer !== null) {
      clearTimeout(this.newReplySettleTimer);
      this.newReplySettleTimer = null;
    }
    this.clearQueue();
    this.generationSeen = false;
    this.freeAutoReadLock();
    // The remembered label is kept only while Autoplay is on (privacy.md). The
    // in-memory copy stays for this session so toggling back on still works.
    try {
      localStorage.removeItem(READ_ALOUD_SIGNATURE_KEY);
    } catch {
      // storage unavailable: nothing to remove
    }
  }

  // Cheap per-mutation work: ignore batches wholly inside our own player (its
  // progress churn is not conversation activity), note positive generation
  // evidence at most every GENERATION_CHECK_MS, and (re)arm the settle timer so
  // the scan runs once the thread has been quiet (the streamed text has stopped
  // changing).
  private onThreadMutations(records: MutationRecord[]): void {
    // A queued batch can still arrive after the page is torn down (an extension
    // update, or a closed tab): the document is gone, so there is nothing to do.
    if (!document?.body) return;
    // Ignore batches wholly inside our own player (its progress churn) or inside
    // an editable (the composer): typing there is not conversation activity and
    // must not keep pushing the settle scan back (A20).
    let relevant = false;
    for (const record of records) {
      const node = record.target;
      const el = node.nodeType === Node.TEXT_NODE ? node.parentElement : (node as Element);
      if (!this.inPlayer(node) && !isEditableTarget(el)) {
        relevant = true;
        break;
      }
    }
    if (!relevant) return;
    const now = Date.now();
    if (now - this.lastGenerationCheck >= GENERATION_CHECK_MS) {
      this.lastGenerationCheck = now;
      if (this.chatGptGenerating()) {
        this.generationSeen = true;
        // Remember what is on the page while generating, so a /c/<id> commit for
        // this same reply reads as the same chat, not a switch (A6/A7).
        for (const holder of document.querySelectorAll(MESSAGE_ID_SELECTOR)) {
          const id = messageIdOf(holder)?.value;
          if (id) this.generationIds.add(id);
        }
      }
    }
    this.scheduleNewReplyScan();
  }

  private scheduleNewReplyScan(): void {
    if (this.newReplySettleTimer !== null) clearTimeout(this.newReplySettleTimer);
    this.newReplySettleTimer = window.setTimeout(() => {
      this.newReplySettleTimer = null;
      this.scanForNewReply();
    }, NEW_REPLY_SETTLE_MS);
  }

  // Treat the page as a fresh conversation: everything present is pre-existing,
  // and there is no pending generation or queued reply.
  private resetConversation(page: string): void {
    this.newReplyPage = page;
    this.seenReplies = new Set<string>();
    for (const holder of document.querySelectorAll(MESSAGE_ID_SELECTOR)) {
      const id = messageIdOf(holder);
      if (id) this.seenReplies.add(id.value);
    }
    this.generationSeen = false;
    this.generationIds.clear();
    this.userStopped = false;
    this.userStoppedIds.clear();
    this.clearQueue();
  }

  // A message we already know about — a seen reply, or one that was on the page
  // while this generation ran — is still shown: a URL change is then the
  // same chat (a within-chat change, or a new chat gaining its /c/<id> URL),
  // not a switch to a different conversation.
  private sameChatConnected(): boolean {
    for (const holder of document.querySelectorAll(MESSAGE_ID_SELECTOR)) {
      const id = messageIdOf(holder)?.value;
      if (!id || !(this.seenReplies.has(id) || this.generationIds.has(id))) continue;
      if (!inHiddenPart(holder)) return true; // the chat switched away from may stay, hidden (RT-161)
    }
    return false;
  }

  // Mark every message id on the page as accounted for, so none is ever read as
  // if it were new.
  private markAllSeen(): void {
    for (const holder of document.querySelectorAll(MESSAGE_ID_SELECTOR)) {
      const id = messageIdOf(holder)?.value;
      if (id) this.seenReplies.add(id);
    }
  }

  // ChatGPT is generating somewhere on the page (its Stop control is present).
  // The one shared signal for both the Autoplay new-reply watch and auto-scroll,
  // so both react the same way. Two layers, most specific first; both fail safe.
  private chatGptGenerating(): boolean {
    // Layer 1: the stable, language-independent selectors.
    if (queryShown(STOP_CONTROL_SELECTOR)) return true;
    // Layer 2: the 2026-12 layout's plain composer Stop button (no data-testid).
    return this.composerStopPresent();
  }

  // ChatGPT's composer: the <form> holding the prompt textbox. The live 2026-12
  // layout uses a ProseMirror contenteditable (role="textbox", no id); older
  // builds used #prompt-textarea. Resolve the textbox most-specific first, then
  // its enclosing form (its stable wrapper), falling back to the closest form of
  // any contenteditable textbox. Never our own player, nor a hidden chat's.
  private composerOf(): Element | null {
    const textbox =
      queryShown('#prompt-textarea') ??
      queryShown('[role="textbox"][contenteditable="true"], .ProseMirror[contenteditable="true"]') ??
      queryShown('form textarea, form [contenteditable]:not([contenteditable="false"])') ??
      queryShown('[contenteditable]:not([contenteditable="false"])');
    if (!textbox) return null;
    const composer = textbox.closest('form') ?? textbox.parentElement;
    return composer && !composer.closest('#custom-chatgpt-audio-player') ? composer : null;
  }

  // Whether a composer button is ChatGPT's Stop control: an exact (trimmed,
  // case-insensitive) Stop label, or the square stop glyph that replaces the
  // send arrow — the glyph keeps it language-robust where the label is localized.
  private looksLikeComposerStop(button: Element): boolean {
    const label = button.getAttribute('aria-label')?.trim().toLowerCase();
    if (label && COMPOSER_STOP_LABELS.has(label)) return true;
    return !!button.querySelector('svg rect'); // the square stop glyph
  }

  // A Stop control sitting in the composer: its primary action button during
  // generation. The structural guard — inside the composer, never inside our own
  // player — keeps a bare "Stop" from matching an unrelated page button (and our
  // player's "Close player and stop playback" is both outside the composer and
  // not an exact "Stop"). Fail safe: no composer, no match.
  private composerStopPresent(): boolean {
    const composer = this.composerOf();
    if (!composer) return false;
    for (const button of composer.querySelectorAll('button')) {
      if (button.closest('#custom-chatgpt-audio-player')) continue; // never our own
      if (this.looksLikeComposerStop(button)) return true;
    }
    return false;
  }

  // Whether a clicked target is ChatGPT's own Stop control, in either layout —
  // so pressing Stop still marks the generation user-stopped (its partial reply
  // is never auto-read). Layer 1 by selector; layer 2 by the composer matcher.
  private isStopControl(target: Element): boolean {
    if (target.closest(STOP_CONTROL_SELECTOR)) return true;
    const button = target.closest('button');
    if (!button || button.closest('#custom-chatgpt-audio-player')) return false;
    const composer = this.composerOf();
    return !!composer && composer.contains(button) && this.looksLikeComposerStop(button);
  }

  // The Read aloud button for this message id, found by the remembered label and
  // tied back to the message (the same button/message mapping replay uses).
  private readAloudButtonFor(id: string): HTMLElement | null {
    const signature = this.readAloudSignature;
    if (!signature) return null;
    for (const button of this.buttonsLabelled(signature.label)) {
      const holder = replyForButton(button);
      if (holder && messageIdOf(holder)?.value === id) return button;
    }
    return null;
  }

  // The last assistant reply on the page: the last Read aloud button (document
  // order), mapped back to its message. One buttonsLabelled pass, walked from
  // the end, so the scan stays cheap on a long thread.
  private lastAssistantReply(): { id: string; button: HTMLElement } | null {
    if (!this.readAloudSignature) return null;
    const buttons = this.buttonsLabelled(this.readAloudSignature.label);
    for (let i = buttons.length - 1; i >= 0; i--) {
      const id = messageIdOf(replyForButton(buttons[i]))?.value;
      if (id) return { id, button: buttons[i] };
    }
    return null;
  }

  // A clip is bound, loading, playing or paused, or an auto-start is in flight:
  // the new reply must wait (the ended chain reads it), never cut current audio.
  // A request that has gone unanswered past NO_RESPONSE_RELEASE_MS no longer
  // counts (RT-98): otherwise one hung request would queue every later reply.
  // Nor does a clip that stopped on an error (a media error, or the next reply
  // not starting): it stays bound under the message, but nothing is playing
  // or about to (RT-112).
  private busyWithClip(): boolean {
    return (
      (!!this.audioPlayer && !this.currentState.hasError) ||
      (!!this.pendingRequestId && !this.requestOverdue) ||
      this.autoAdvancing ||
      this.retry !== null // Try again is pressing Read aloud: a clip is on its way
    );
  }

  // The thread has been quiet for a moment: if Autoplay is on and a brand-new
  // assistant reply has finished generating in this conversation, read it (or
  // queue it if a clip is playing). Fail safe throughout.
  private scanForNewReply(): void {
    // Another tab may have turned Autoplay off (RT-34); the observer is still
    // connected, so re-check the live setting here.
    if (!loadPrefs().continuous) return;

    // A URL change: keep state within the same chat — a brand-new chat gaining
    // its /c/<id> URL (the first reply is still unseen and must be read), or a
    // within-chat change where a known message is still on the page. Otherwise a
    // real switch: the new chat's replies are pre-existing (like interceptor.ts).
    const page = location.pathname;
    if (page !== this.newReplyPage) {
      // Same chat only if a message we already knew about — or one that was on
      // the page while this generation ran — is still connected (like
      // interceptor.ts's clickedNode check). Otherwise a real switch: reseed.
      if (this.sameChatConnected()) this.newReplyPage = page;
      else {
        this.resetConversation(page);
        return;
      }
    }

    // The user's own recent click owns the next request; don't race it, but do
    // come back once that window passes (so a fast reply is still read) (A9).
    if (this.lastClicked && Date.now() - this.lastClicked.at < CLICK_TO_REQUEST_MS) {
      this.scheduleNewReplyScan();
      return;
    }

    // Still generating: note the evidence and wait for the next quiet moment.
    if (this.chatGptGenerating()) {
      this.generationSeen = true;
      return;
    }
    // No evidence of a generation since the last scan: everything on the page is
    // pre-existing (load-time hydration, a lazy mount, a branch swap). Mark it
    // all seen so none of it is ever read as new (A1-A5).
    if (!this.generationSeen) {
      this.markAllSeen();
      return;
    }

    // A generation finished.
    // Account for the whole cycle now — even with no remembered label (candidate
    // is null then) — so nothing lingers and fresh evidence is required next time.
    const candidate = this.lastAssistantReply(); // null without a signature
    const isNew = !!candidate && !this.seenReplies.has(candidate.id);
    // The user pressed Stop: skip only the partial reply they stopped (one of
    // the ids present at the Stop click), not a brand-new reply they regenerated
    // moments later.
    const stopped = this.userStopped && !!candidate && this.userStoppedIds.has(candidate.id);
    this.markAllSeen();
    this.generationSeen = false;
    this.userStopped = false;
    this.userStoppedIds.clear();
    this.generationIds.clear();
    if (stopped || !candidate || !isNew) return;

    // Never cut the current clip: the reply waits in the queue. A clip of this
    // tab's own reads it when it ends (the ended chain); with none, it is read
    // now, unless another tab is playing (RT-104).
    this.queuedReplies.push({ id: candidate.id, at: Date.now() });
    if (this.busyWithClip()) return;
    debugLog('[ChatGPT Read Aloud Controller]: Autoplay reading a new reply', candidate.id);
    this.startQueuedWhenFree();
  }

  // Start the oldest queued reply (a brand-new reply that could not be read at
  // once) whose button is there to press. Returns whether one was started.
  private startQueuedReply(scroll = true): boolean {
    this.stopWaitingForTabs();
    for (let next = this.queuedReplies.shift(); next; next = this.queuedReplies.shift()) {
      const button = this.readAloudButtonFor(next.id);
      if (!button) continue;
      this.startReadAloudOn(button, this.readAloudSignature?.menuItemLabel, scroll);
      return true;
    }
    return false;
  }

  private unqueue(id: string): void {
    this.queuedReplies = this.queuedReplies.filter((queued) => queued.id !== id);
  }

  // The queue is cleared only by Close or Escape, ChatGPT's Stop, a chat
  // switch, Autoplay being turned off, or the queued reply being started
  // (RT-103). An automatic ending never clears it: see continueAfterEnding.
  private clearQueue(): void {
    this.queuedReplies = [];
    this.stopWaitingForTabs();
  }

  // The one step every automatic ending takes (RT-103), so a new reply queued
  // meanwhile is neither lost nor left for some later, unrelated clip.
  // readThrough: the clip played to its end, so reading goes on in page order
  // (owner 2026-12-07): the next reply on the page first, and only with none,
  // the reply queued while it played. So [r1, r2] with r3 generated mid-r1
  // plays r2 then r3, skipping nothing. Otherwise the clip failed: the page
  // chain stops there (it would click reply after reply into the same
  // failure), and only the queued new reply is read, once: if that start fails
  // too, nothing more is started. Returns whether a reply was started while
  // the ended clip is still bound (the caller watches that it does start).
  private continueAfterEnding(readThrough: boolean): boolean {
    // Read the setting now: another tab may have changed it (RT-34)
    if (!loadPrefs().continuous) return false;
    if (readThrough) return this.playNextReply() || this.startQueuedReply();
    // (while a clip is on its way after all, e.g. Try again is pressing Read
    // aloud, the queued reply keeps waiting for that clip)
    if (!this.queuedReplies.length || this.busyWithClip() || this.heldByFailure()) return false;
    if (this.startedAfterFailure) {
      this.startedAfterFailure = false;
      this.clearQueue();
      return false;
    }
    this.startedAfterFailure = true;
    this.startQueuedWhenFree();
    return false;
  }

  // A failure that Try again can fix is on show: the queued replies wait behind
  // it (owner 2026-12-30, RT-126). Starting one would take the error, Try again
  // and the listener's place away, most likely into the same broken connection.
  // They are read after the retried clip, or once Try again gives up.
  private heldByFailure(): boolean {
    return this.currentState.hasError && this.errorRetryShort !== null && this.retryOffered();
  }

  // An automatic ending that was a failure: nothing is playing here any more,
  // so other tabs may read (RT-112), and a reply queued here gets its turn
  // (unless it waits for Try again: heldByFailure).
  private afterFailure(): void {
    this.autoAdvancing = false;
    this.freeAutoReadLock();
    this.continueAfterEnding(false);
  }

  // No clip is bound or on its way here, and a new reply is queued: read it
  // now, unless a clip is playing in another ChatGPT tab — then it waits, and
  // is read when that audio ends (RT-104). A background tab reads too; if the
  // browser blocks playback without a gesture it fails quietly (the play button
  // still works) — the intended hands-free behaviour. No scroll (M3).
  private startQueuedWhenFree(): void {
    if (!this.queuedReplies.length || this.busyWithClip() || this.heldByFailure() || !loadPrefs().continuous) {
      // Nothing to read, or a clip of this tab's own will read it when it ends
      this.stopWaitingForTabs();
      return;
    }
    const start = (): boolean => {
      if (!this.startQueuedReply(false)) return false;
      // No ended chain is driving this: recover ourselves if nothing starts.
      this.armAdvanceTimeout();
      return true;
    };
    const locks = (navigator as unknown as { locks?: AutoReadLockManager }).locks;
    if (!locks?.request) {
      start();
      return;
    }
    if (this.autoReadLockAsked) return;
    this.freeAutoReadLock(); // (not ours to keep while nothing plays here)
    this.autoReadLockAsked = true;
    let answered = false;
    let held = false;
    locks
      .request(AUTOREAD_LOCK, { ifAvailable: true }, (lock) => {
        answered = true;
        this.autoReadLockAsked = false;
        // A clip is playing in another tab: wait until it has stopped
        if (!lock) {
          debugLog('[ChatGPT Read Aloud Controller]: another tab is playing; the new reply waits');
          this.waitForOtherTabs();
          return undefined;
        }
        // Grant is async: a clip may have started here meanwhile (the user's
        // click), or the queue was cleared. Then there is nothing to hold.
        if (!this.queuedReplies.length || this.busyWithClip() || this.heldByFailure() || this.releaseAutoReadLock || !start()) return undefined;
        held = true;
        this.autoReadPausedSince = 0;
        // Hold the lock until the clip we started (and its chain) stops — or it
        // is released by stopAudio / the advance timeout / the pause watchdog.
        return new Promise<void>((resolve) => {
          this.releaseAutoReadLock = resolve;
        });
      })
      .then(() => {
        if (held) this.tellTabsFree();
      })
      .catch(() => {
        // lock errors: behave as if no lock API
        this.autoReadLockAsked = false;
        if (!answered && this.queuedReplies.length && !this.busyWithClip() && !this.heldByFailure()) start();
      });
  }

  // A clip is starting or playing here: hold the lock (shared), so Autoplay in
  // other tabs waits for it, whoever started it (RT-104). Only while Autoplay
  // is on: with it off no tab auto-reads, and nothing is asked for. If another
  // tab is auto-reading right now the lock is not available; the user's own
  // click plays regardless, and the poll asks again while it does.
  private holdPlayingLock(): void {
    if (this.releaseAutoReadLock || this.playingLockAsked || !this.busyWithClip()) return;
    const locks = (navigator as unknown as { locks?: AutoReadLockManager }).locks;
    if (!locks?.request || !loadPrefs().continuous) return;
    this.playingLockAsked = true;
    this.lastPlayingLockTry = Date.now();
    let held = false;
    locks
      .request(AUTOREAD_LOCK, { mode: 'shared', ifAvailable: true }, (lock) => {
        this.playingLockAsked = false;
        if (!lock || this.releaseAutoReadLock || !this.busyWithClip()) return undefined;
        held = true;
        this.autoReadPausedSince = 0;
        return new Promise<void>((resolve) => {
          this.releaseAutoReadLock = resolve;
        });
      })
      .then(() => {
        if (held) this.tellTabsFree();
      })
      .catch(() => {
        this.playingLockAsked = false;
      });
  }

  private freeAutoReadLock(): void {
    if (this.releaseAutoReadLock) {
      this.releaseAutoReadLock();
      this.releaseAutoReadLock = null;
    }
    this.autoReadPausedSince = 0;
  }

  // The queued reply waits for the other tab: ask again when a tab says it
  // stopped playing, and every so often (a closed or crashed tab says nothing;
  // its lock is released by the browser).
  private waitForOtherTabs(): void {
    this.openTabsChannel();
    if (this.otherTabTimer !== null) return;
    this.otherTabTimer = window.setInterval(() => this.startQueuedWhenFree(), OTHER_TAB_RETRY_MS);
  }

  private stopWaitingForTabs(): void {
    if (this.otherTabTimer !== null) clearInterval(this.otherTabTimer);
    this.otherTabTimer = null;
  }

  // Opened only by a tab that waits or has held the lock, so nothing is set up
  // while Autoplay is off. Two messages: 'free' (a tab stopped playing) makes a
  // waiting tab ask for the lock again. { pausedAt } (a tab gives up its turn
  // because its clip was paused, and when) makes it forget the replies it had
  // waiting by then: a pause must not make another tab speak (RT-132). A page
  // script could forge either; it could only cause one of those two things.
  private openTabsChannel(): BroadcastChannel | null {
    if (this.tabsChannel || typeof BroadcastChannel === 'undefined') return this.tabsChannel;
    try {
      this.tabsChannel = new BroadcastChannel(TABS_CHANNEL);
      this.tabsChannel.addEventListener('message', (event) => {
        const pausedAt = event.data?.pausedAt;
        if (typeof pausedAt === 'number') this.pauseHeard = true;
        if (this.otherTabTimer === null) return;
        if (typeof pausedAt === 'number') this.queuedReplies = this.queuedReplies.filter(({ at }) => at > pausedAt);
        this.startQueuedWhenFree();
      });
    } catch {
      // unavailable: the waiting tab's own timer is enough
    }
    return this.tabsChannel;
  }

  // This tab's lock has been released (the lock manager confirmed it)
  private tellTabsFree(): void {
    this.tellTabs('free');
  }

  private tellTabs(message: 'free' | { pausedAt: number }): void {
    try {
      this.openTabsChannel()?.postMessage(message);
    } catch {
      // closed or unavailable: waiting tabs ask again on their own
    }
  }

  // While we hold the lock, release it if the clip has sat paused (or gone, or
  // with no more audio arriving, RT-130) for over 30 s, so one tab can't block
  // the rest. Released, it is taken again once the clip plays on.
  private checkAutoReadLockIdle(): void {
    const audio = this.audioPlayer;
    const playing = !!audio && !audio.paused && !audio.ended && this.notice !== 'stalled';
    if (!this.releaseAutoReadLock) {
      if (playing && Date.now() - this.lastPlayingLockTry >= PLAYING_LOCK_RETRY_MS) this.holdPlayingLock();
      return;
    }
    if (playing) {
      this.autoReadPausedSince = 0;
      return;
    }
    const now = Date.now();
    if (!this.autoReadPausedSince) this.autoReadPausedSince = now;
    else if (now - this.autoReadPausedSince > AUTOREAD_PAUSE_RELEASE_MS) {
      if (audio?.paused && !audio.ended) this.tellTabs({ pausedAt: this.autoReadPausedSince });
      this.freeAutoReadLock();
    }
  }

  private forgetReadAloudSignature(): void {
    this.readAloudSignature = null;
    try {
      localStorage.removeItem(READ_ALOUD_SIGNATURE_KEY);
    } catch {
      // storage unavailable: nothing to remove
    }
  }

  // Remember how a read-aloud was started, so Autoplay can start a brand-new
  // reply by the same button label and menu path. Only interface text ("Read
  // aloud"), never conversation text; only when the button sits in a real
  // message (messageId resolved — a stray labelled button elsewhere maps to no
  // reply, so it can't poison the label); capped so it stays a short UI label.
  // Held in memory for the session; persisted to storage only while Autoplay is
  // on (privacy.md).
  private recordReadAloudSignature(source: ClickSource): void {
    if (!source.messageId || source.ambiguous || source.label.length > READ_ALOUD_LABEL_MAX) return;
    const menuItemLabel =
      source.menuItemLabel && source.menuItemLabel.length <= READ_ALOUD_LABEL_MAX ? source.menuItemLabel : undefined;
    this.readAloudSignature = menuItemLabel ? { label: source.label, menuItemLabel } : { label: source.label };
    if (loadPrefs().continuous) saveReadAloudSignature(this.readAloudSignature);
  }

  // Loading ended without a clip: say so, and stop claiming shortcut commands
  // for this tab
  private failLoading(copy = this.failureCopy(undefined)): void {
    this.pendingRequestId = null;
    this.stopLoadingWatch();
    this.handleAudioError(copy.full, copy.short, copy.details);
    this.afterFailure(); // the clip errored: let other tabs read, and a queued reply have its turn
  }

  // The sentence for a failed read-aloud. The interceptor sends a fixed code,
  // and anything else (a page can forge these messages) gets the general
  // sentence, so no text from a message is ever shown (RT-100). partway: the
  // clip had started and played what arrived.
  // details: what the interceptor's message said about it (untrusted, see
  // detailsLine); own: the player's own words for a failure it found itself.
  private failureCopy(
    reason: unknown,
    partway = false,
    details: unknown = null,
    own = { stage: 'request', cause: 'unknown' },
  ): FailureCopy {
    const line = detailsLine(details, own);
    if (reason === 'offline') {
      return {
        full: t('pOffline', "You're offline. Try Read aloud again."),
        short: t('pOfflineShort', "You're offline."),
        details: line,
      };
    }
    if (reason === 'rate-limited') {
      return {
        full: t('pRateLimited', 'ChatGPT is limiting requests right now. Wait a moment. Try Read aloud again.'),
        short: t('pRateLimitedShort', 'ChatGPT is limiting requests right now. Wait a moment.'),
        details: line,
      };
    }
    if (partway) {
      return {
        full: t('pCutShort', "The rest of the audio didn't load. Try Read aloud again."),
        short: t('pCutShortShort', "The rest of the audio didn't load."),
        details: line,
      };
    }
    return {
      full: t('pLoadError', "Couldn't load the audio. Try Read aloud again."),
      short: t('pLoadErrorShort', "Couldn't load the audio."),
      details: line,
    };
  }

  // ---- Resume: never lose the listener's place to a failure ----
  //
  // When a read-aloud fails partway, the place is remembered and given to the
  // interceptor, which starts ChatGPT's next request for that same reply
  // there (Try again, or the user pressing Read aloud on it again). The
  // extension still never asks for audio itself, and a clip that did not
  // fail always starts at 0:00. The place is forgotten on normal completion,
  // Close, a different reply and a chat change.

  // Where to pick up for a clip that stopped at `position`: a few seconds
  // earlier, at the start of the last sentence Follow along placed with
  // confidence when there is one close by, else at a phrase start, else at
  // that time. Null within the first few seconds.
  private resumeTarget(position: number): number | null {
    const latest = position - RESUME_BACK_S;
    if (!(latest >= RESUME_MIN_S)) return null;
    if (this.approximate()) return Math.round(latest * 1000) / 1000; // times on this timeline are rough: no snapping
    const lastIn = (starts: number[], window: number): number | null => {
      // (never a start so near the beginning that it is not worth resuming at)
      const earliest = Math.max(RESUME_MIN_S, latest - window);
      const inWindow = starts.filter((start) => Number.isFinite(start) && start <= latest && start >= earliest);
      return inWindow.length ? Math.max(...inWindow) : null;
    };
    const sentences = (this.currentSentences() ?? [])
      .filter((sentence) => sentence.decided !== false && sentence.analysed !== false)
      .map((sentence) => sentence.time);
    const phrases = this.pausesKnown ? this.phraseStarts : this.provisionalPhraseStarts;
    const target = lastIn(sentences, RESUME_SENTENCE_WINDOW_S) ?? lastIn(phrases, SNAP_WINDOW_S) ?? latest;
    return Math.round(target * 1000) / 1000;
  }

  // The current clip failed, or is about to be tried again: note where the
  // listener was. Call before the clip's state is reset.
  private rememberPlace(): void {
    const audio = this.audioPlayer;
    const requestId = audio?.dataset.requestId ?? this.pendingRequestId;
    const source = this.currentSource;
    const kept = this.resumePlace;
    if (!requestId) return;
    const position = audio ? audio.currentTime : NaN;
    this.placedAt = position;
    let time: number | null = null;
    if (kept && kept.requestId === requestId && (!audio || Math.abs(position - kept.time) < 0.25)) {
      // A resumed clip that failed again before it played anything: the
      // place stands (not a few seconds earlier with every try)
      time = kept.time;
    } else if (audio && Number.isFinite(position)) {
      time = this.resumeTarget(position);
    }
    // Only for a reply that can be told apart, in the chat on screen
    const messageId = source?.messageId && !source.ambiguous && source.page === location.pathname ? source.messageId.value : null;
    if (time === null || !messageId) return this.forgetResumePlace(requestId);
    if (kept?.told === requestId && kept.time === time) return;
    this.resumePlace = { messageId, page: location.pathname, time, requestId, told: requestId };
    window.postMessage({ source: MESSAGE_SOURCE, type: 'RESUME_PLACE', requestId, time }, window.location.origin);
  }

  // Tells the interceptor too, but only if there was a place to forget
  private forgetResumePlace(requestId = this.resumePlace?.requestId): void {
    if (!this.resumePlace) return;
    this.resumePlace = null;
    window.postMessage({ source: MESSAGE_SOURCE, type: 'RESUME_PLACE', requestId }, window.location.origin);
  }

  // Playback picked up at the place: say so, on screen (in the tip line, for
  // one rotation) and to a screen reader. Skip back and Home start over.
  private sayResumed(): void {
    this.resumedToSay = false;
    if (this.audioPlayer?.dataset.resumed !== 'true') return; // the new clip was shorter: it plays from its start
    const text = t('pResumed', 'Resumed near where it stopped');
    this.announce(text);
    const tip = this.playerUI?.querySelector('.tip') as HTMLElement | null;
    if (!tip) return;
    this.writeTip(tip, [], text);
    this.holdTip = true;
    this.tipHoldUntil = Date.now() + TIP_INTERVAL_MS;
  }

  // The position Follow along may take as heard. A resumed clip waits at its
  // place for the audio to arrive: nothing up to there was heard in this
  // clip, so sentences before it are not locked as passed.
  private heardPosition(): number {
    const audio = this.audioPlayer;
    if (!audio) return 0;
    const waiting = audio.dataset.resumed === 'true' && isStreaming(audio) && bufferedAhead(audio) === 0;
    return waiting ? Math.min(audio.currentTime, bufferedEnd(audio)) : audio.currentTime;
  }

  // ---- A clip that started before this script was listening (RT-118) ----
  //
  // The interceptor runs at document_start, this script at document_idle. A
  // Read aloud pressed in between (a page that is usable while it is still
  // loading) plays with no player: no pause, no Close. So a clip found
  // playing is picked up, at start-up and when one of its later messages
  // arrives. Only a request whose start this script never saw qualifies (its
  // number is higher than any seen), so a clip the user closed is never
  // brought back, and only the interceptor's own element with a blob source.

  private noteRequest(requestId: string): void {
    const number = requestNumber(requestId);
    if (number > this.lastRequestNumber) this.lastRequestNumber = number;
  }

  private adoptClip(requestId?: string): void {
    if (this.audioPlayer || this.pendingRequestId) return;
    const audio = document.getElementById(AUDIO_ELEMENT_ID) as HTMLAudioElement | null;
    const id = audio?.dataset.requestId;
    if (!audio || !id || (requestId !== undefined && id !== requestId)) return;
    if (!(requestNumber(id) > this.lastRequestNumber) || !audio.src.startsWith('blob:') || audio.ended) return;
    this.noteRequest(id);
    this.resetToInitialState();
    this.currentSource = null; // the click that started it was not seen
    this.pendingRequestId = id;
    this.showPlayerDisabled();
    this.bindCompletedAudio(id);
  }

  // The interceptor replaced the element of the clip being played with a new
  // one for the same request (a stream that broke in our own code, RT-119):
  // move to it.
  private followReplacedClip(requestId: string): void {
    const audio = document.getElementById(AUDIO_ELEMENT_ID) as HTMLAudioElement | null;
    if (!audio || audio === this.audioPlayer || audio.dataset.requestId !== requestId) return;
    const source = this.currentSource;
    this.resetToInitialState();
    this.currentSource = source;
    this.pendingRequestId = requestId;
    this.bindCompletedAudio(requestId);
  }

  // ---- A clip far too short for its reply (RT-99) ----

  // One console line when a finished clip is far shorter than its reply's
  // text could be read in: ChatGPT may have sent a truncated clip. Local
  // console only, no UI, and the text itself is never printed. Deliberately
  // hard to trigger: prose only (code, tables and math are read differently
  // or not at all), a reply long enough to judge, and under half of the
  // fastest plausible reading.
  private checkClipLength(duration: number): void {
    const source = this.currentSource;
    const audio = this.audioPlayer;
    if (!audio || isStreaming(audio) || !source?.messageId || source.page !== location.pathname) return;
    const id = source.messageId.value;
    if (this.shortClipWarned.has(id)) return;
    const root = findReplyById(source.messageId);
    if (!root || root.querySelector('pre, table, .katex')) return;
    const expected = speechWeight(readReplyText(root).text) * SEEK_RATE_MIN;
    if (expected < SHORT_CLIP_MIN_EXPECTED_S || duration >= expected * SHORT_CLIP_SHARE) return;
    this.shortClipWarned.add(id);
    warn(
      `this clip is far shorter than its reply's text: stage=playback cause=short-clip ` +
        `seconds=${Math.round(duration)} expected-at-least=${Math.round(expected)}${versionTag()}`,
    );
  }

  // ---- Try again: press ChatGPT's own Read aloud for the reply that failed ----
  //
  // The extension never asks for the audio itself. Try again finds the reply
  // the failed clip was started from and presses ChatGPT's own control there,
  // exactly as the user would; ChatGPT then makes its request as usual.

  // ChatGPT's control for the reply the current clip was started from, or
  // null when it cannot be told apart safely: no click on a reply explains
  // the clip, the user has switched chats, or the reply is off the page.
  // `stop`: the control is there but no longer carries its Read aloud label —
  // ChatGPT relabels it while it reads (or waits for audio), so pressing it
  // stops that first.
  private retryControl(): { button: HTMLElement; stop: boolean } | null {
    const source = this.currentSource;
    if (!source?.messageId || source.ambiguous || source.page !== location.pathname) return null;
    const id = source.messageId.value;
    const inReply = (button: Element): boolean => messageIdOf(replyForButton(button))?.value === id;
    // Found again by label and message id, so a re-rendered reply still works
    // and a different reply can never be pressed
    const start = this.buttonsLabelled(source.label).find(inReply);
    if (start) return { button: start, stop: false };
    // Only the very node that was pressed, still in that reply, counts as the
    // same control under another label. (In a menu the item cannot be seen
    // without opening it; the trigger keeps its label, so it is found above.)
    const pressed = source.button;
    if (!source.menuItemLabel && pressed.isConnected && pressed.getAttribute('aria-label') && inReply(pressed)) {
      return { button: pressed, stop: true };
    }
    return null;
  }

  private retryOffered(): boolean {
    return !this.retryGaveUp && (this.retry !== null || this.retryControl() !== null || this.retryScroller() !== null);
  }

  // ChatGPT draws a reply's buttons only near the view (see lookBeside), so in
  // a long reply the control is often not in the page when a download breaks.
  // What to scroll to have it drawn, or null when that cannot help: the reply's
  // end is on screen, or the page is hidden and draws nothing. Only after a
  // failure: before one, ChatGPT may show Stop there, which a redrawn button
  // gives no way to recognise.
  private retryScroller(): Element | null {
    const source = this.currentSource;
    if (!this.currentState.hasError || document.hidden) return null;
    if (!source?.messageId || source.ambiguous || source.page !== location.pathname) return null;
    const holder = findReplyById(source.messageId);
    if (holder) return this.endOutOfView(holder) ? this.scrollContainerFor(holder) : null;
    const shown = [...document.querySelectorAll(MESSAGE_ID_SELECTOR)].find((element) => !inHiddenPart(element));
    return shown ? this.scrollContainerFor(shown) : null;
  }

  // Try again, one step of scrolling to the reply's end, or looking for the
  // reply around where the page was. Returns false when there is nothing (more)
  // to try; the page is then back where it was.
  private lookForRetried(retry: NonNullable<typeof this.retry>, now: number): boolean {
    const scroller = retry.look?.scroller ?? this.retryScroller();
    if (!scroller) return false;
    retry.look ??= { scroller, origin: scroller.scrollTop, hops: 0, nextAt: 0, deadline: now + REPLY_SEARCH_MS };
    const look = retry.look;
    if (now > look.deadline || !scroller.isConnected || document.hidden) {
      if (scroller.isConnected) this.jumpTo(scroller, look.origin);
      return false;
    }
    if (now < look.nextAt) return true;
    look.nextAt = now + RETURN_HOP_MS;
    const holder = this.currentSource?.messageId ? findReplyById(this.currentSource.messageId) : null;
    const height = scroller.clientHeight;
    if (holder) {
      const below = holder.getBoundingClientRect().bottom - scroller.getBoundingClientRect().top;
      this.jumpTo(scroller, scroller.scrollTop + below - height * 0.6);
      return true;
    }
    look.hops++;
    const step = Math.ceil(look.hops / 2) * (look.hops % 2 ? -1 : 1);
    this.jumpTo(scroller, look.origin + step * height * RETURN_HOP_VIEWS);
    return true;
  }

  // The Try again button was pressed (in the error, or beside "The audio
  // stopped arriving"). One press starts one attempt: a second press, or a
  // double click, while it is under way does nothing.
  private tryAgain(): void {
    if (this.retry || this.retryGaveUp) return;
    if (!this.retryOffered()) {
      this.renderRetry(); // the reply left the page since the button was drawn
      return;
    }
    // Pressed beside "The audio stopped arriving": the clip is still there,
    // and this is where the listener is. (After an error the place was taken
    // when the clip failed.)
    const placed = !!this.audioPlayer && !this.currentState.hasError;
    if (placed) this.rememberPlace();
    this.retry = {
      phase: 'start',
      stopped: false,
      deadline: 0,
      timer: window.setInterval(() => this.stepRetry(), RETRY_STEP_MS),
    };
    this.renderRetry(); // busy
    // The place just sent must reach the interceptor before ChatGPT's request
    // does. Pressing ChatGPT's Stop sends nothing, so that goes ahead; a
    // press of Read aloud waits for the timer's first step.
    if (!placed || this.retryControl()?.stop) this.stepRetry();
  }

  // One look at the page. The attempt ends when ChatGPT's request arrives
  // (SYNTHESIZE_REQUEST_INTERCEPTED cancels it), on Close, or when a wait
  // runs out. Each control is pressed at most once.
  private stepRetry(): void {
    const retry = this.retry;
    if (!retry) return;
    const now = Date.now();
    if (retry.phase === 'start') {
      const control = this.retryControl();
      if (!control && !retry.stopped && this.lookForRetried(retry, now)) return;
      if (!control || (control.stop && retry.stopped)) {
        // After ChatGPT's Stop, its Read aloud should come back; otherwise
        // the control is gone
        if (!retry.stopped || now >= retry.deadline) this.failRetry();
        return;
      }
      if (control.stop) {
        retry.stopped = true;
        retry.deadline = now + RETRY_STOP_WAIT_MS;
        control.button.click();
        return;
      }
      const menu = !!this.currentSource?.menuItemLabel;
      retry.phase = menu ? 'menu' : 'request';
      retry.deadline = now + (menu ? RETRY_MENU_WAIT_MS : ADVANCE_TIMEOUT_MS);
      control.button.click(); // ChatGPT's own Read aloud, or the menu that holds it
      if (!menu) return;
    }
    if (retry.phase === 'menu') {
      const label = this.currentSource?.menuItemLabel;
      const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
        (el) => (el.getAttribute('aria-label') || el.textContent?.trim()) === label,
      );
      if (item) {
        retry.phase = 'request';
        retry.deadline = now + ADVANCE_TIMEOUT_MS;
        item.click();
      } else if (now >= retry.deadline) {
        // The menu has no Read aloud item (it may be offering Stop). An item
        // we cannot recognise is never pressed: close the menu we opened.
        this.closeOpenMenu();
        this.failRetry();
      }
      return;
    }
    if (now >= retry.deadline) this.failRetry(); // pressed, but ChatGPT asked for nothing
  }

  private cancelRetry(): void {
    if (!this.retry) return;
    clearInterval(this.retry.timer);
    this.retry = null;
  }

  // Try again started nothing. Withdraw the button for this failure (it would
  // do nothing again) and leave the sentence that says how to do it by hand.
  private failRetry(): void {
    this.cancelRetry();
    this.retryGaveUp = true;
    warn("Try again: ChatGPT's Read aloud did not start (ChatGPT may have changed its Read aloud button)");
    if (this.audioPlayer || this.pendingRequestId) {
      this.renderRetry(); // a clip is still bound, or another is on its way
      return;
    }
    // ChatGPT's Stop closed the player on the way: bring the failure back
    if (!this.currentState.hasError) {
      this.showPlayerDisabled();
      this.failLoading(this.failureCopy(undefined, false, null, { stage: 'request', cause: 'no-start' }));
      return;
    }
    this.renderRetry();
    this.continueAfterEnding(false); // a reply that waited behind the failure
  }

  // Draw the Try again buttons to match the page: shown with the short
  // sentence while ChatGPT's control can be pressed, withdrawn (and the full
  // sentence back) while it cannot. Also keeps watching while one is on show.
  private renderRetry(): void {
    const ui = this.playerUI;
    if (!ui) return;
    // A chat change forgets the place (this runs every second while an error
    // or the stalled status is on show)
    if (this.resumePlace && this.resumePlace.page !== location.pathname) this.forgetResumePlace();
    const inError = this.currentState.hasError && this.errorRetryShort !== null;
    const inNotice = !this.currentState.hasError && this.notice === 'stalled';
    const offered = (inError || inNotice) && this.retryOffered();
    if (inError) {
      const errorText = ui.querySelector('.error-text');
      const text = offered ? this.errorRetryShort! : this.currentState.errorMessage;
      // Written only on a change: the error is a live region
      if (errorText && errorText.textContent !== text) errorText.textContent = text;
    }
    if (inNotice) {
      const tip = ui.querySelector('.tip') as HTMLElement | null;
      const text = this.noticeText('stalled');
      if (tip && tip.textContent !== text) this.writeTip(tip, [], text);
    }
    const busy = this.retry !== null;
    const draw = (selector: string, show: boolean, focusInstead: string): void => {
      const button = ui.querySelector(selector) as HTMLElement | null;
      if (!button) return;
      // Hiding the button the user is on would drop focus to the page
      if (!show && document.activeElement === button) {
        this.movingFocusIn = true;
        (ui.querySelector(focusInstead) as HTMLElement | null)?.focus({ preventScroll: true });
        this.movingFocusIn = false;
      }
      button.style.display = show ? '' : 'none';
      if (busy) button.setAttribute('aria-disabled', 'true');
      else button.removeAttribute('aria-disabled');
    };
    draw('.error-message .retry-button', inError && offered, this.currentState.hasError ? '.close-button' : '.play-pause-button');
    draw('.loading-indicator .retry-button', inNotice && offered, '.play-pause-button');

    const watch =
      (inError || inNotice) && (!this.retryGaveUp || this.resumePlace !== null) && ui.classList.contains('visible');
    if (watch && this.retryWatch === null) {
      this.retryWatch = window.setInterval(() => this.renderRetry(), RETRY_OFFER_CHECK_MS);
    } else if (!watch && this.retryWatch !== null) {
      clearInterval(this.retryWatch);
      this.retryWatch = null;
    }
  }

  // ---- A request that never answers (RT-98) ----

  // Watch the request that just went out. The extension never cancels or
  // repeats it: it only says that it is still waiting and, much later, stops
  // Autoplay and the cross-tab lock from waiting on it.
  private startLoadingWatch(): void {
    this.stopLoadingWatch();
    this.loadingSince = Date.now();
    this.loadingTimer = window.setInterval(() => this.checkLoading(), LOADING_CHECK_MS);
  }

  private stopLoadingWatch(): void {
    if (this.loadingTimer !== null) clearInterval(this.loadingTimer);
    this.loadingTimer = null;
    this.requestOverdue = false;
  }

  private checkLoading(): void {
    if (!this.pendingRequestId) return this.stopLoadingWatch();
    const waited = Date.now() - this.loadingSince;
    if (waited >= STILL_WAITING_MS) this.setNotice('waiting');
    if (waited >= NO_RESPONSE_RELEASE_MS && !this.requestOverdue) {
      // Still pending, so a late answer binds and plays as usual; but new
      // replies may now be read, here or in another tab.
      this.requestOverdue = true;
      this.afterFailure();
      warn(`no answer from ChatGPT: stage=request cause=no-response after=${Math.round(waited / 1000)}s${versionTag()}`);
    }
  }

  // ---- Buffering, and a broken download playing out (RT-96, RT-97) ----

  private noticeText(notice: PlayerNotice): string {
    if (notice === 'buffering') return t('pBuffering', 'Buffering…');
    if (notice === 'stalled') {
      return this.retryOffered()
        ? t('pStalledShort', 'The audio stopped arriving.') // the Try again button is beside it
        : t('pStalled', 'The audio stopped arriving. Try Read aloud again.');
    }
    return t('pStillWaiting', 'Still waiting for ChatGPT…');
  }

  // Show a status in place of the rotating tip (with the spinner), or go back
  // to the tips. Announced through the polite status region, and only when it
  // changes, so a screen reader hears "Buffering…" once per stall rather than
  // on every poll. quiet: the player is being reset or showing an error, which
  // says what it needs to itself.
  private setNotice(notice: PlayerNotice | null, quiet = false): void {
    if (this.notice === notice) return;
    this.notice = notice;
    this.playerUI?.classList.toggle('ra-notice', notice !== null);
    const tip = this.playerUI?.querySelector('.tip') as HTMLElement | null;
    if (notice) {
      const text = this.noticeText(notice);
      this.expand(); // folded, the status line is hidden
      if (tip) this.writeTip(tip, [], text);
      this.announce(text);
    } else {
      this.holdTip = false; // the notice replaced whatever was held
      this.renderTip();
      if (quiet) {
        this.announce(''); // not left saying "Buffering…"
      } else {
        this.announcePlaybackStatus();
        this.scheduleCollapse();
      }
    }
    this.updatePlayerContent(); // the spinner
  }

  // The element ran out of audio to play ("waiting", or "stalled")
  private onStarved(): void {
    if (!this.starvedSince) this.starvedSince = Date.now();
    this.starvedAt = this.audioPlayer?.currentTime ?? 0;
    this.checkCutShort(); // a broken download may just have run dry
  }

  // Every poll: keep the "Buffering…" status in step with the element.
  // Starved means the element said it is waiting, has not resumed, is not
  // paused, and has next to nothing buffered ahead.
  private updateBuffering(): void {
    const audio = this.audioPlayer;
    if (!audio) return;
    const now = Date.now();
    const end = bufferedEnd(audio);
    if (end !== this.lastBufferedEnd) {
      this.lastBufferedEnd = end;
      this.bufferGrewAt = now;
    }
    if (this.starvedSince && audio.currentTime > this.starvedAt + 0.05) this.starvedSince = 0; // moved on: playing

    this.checkCutShort();
    if (this.audioPlayer !== audio) return; // it had played out: the error is up
    if (this.cutShortError !== null && Math.abs(audio.currentTime - this.placedAt) >= PLACE_STEP_S) this.rememberPlace();
    const starved =
      this.starvedSince > 0 &&
      !audio.paused &&
      !audio.ended &&
      !this.currentState.hasError &&
      this.cutShortError === null && // no more audio is coming: the error follows instead
      bufferedAhead(audio) < STARVED_AHEAD_S;
    if (!starved) {
      if (this.notice === 'buffering' || this.notice === 'stalled') this.setNotice(null);
      return;
    }
    // Only a clip still downloading can have audio "stop arriving"
    if (isStreaming(audio) && now - Math.max(this.starvedSince, this.bufferGrewAt) >= NO_AUDIO_MS) {
      this.setNotice('stalled');
      if (!this.warnedStalled) {
        this.warnedStalled = true;
        const seconds = Math.round((now - this.starvedSince) / 1000);
        warn(`the audio stopped arriving: stage=playback cause=stalled after=${seconds}s${versionTag()}`);
      }
    } else if (now - this.starvedSince >= BUFFERING_AFTER_MS) {
      this.setNotice('buffering');
    }
  }

  // A clip whose download broke off (RT-96) has nothing more coming. Once the
  // playhead reaches the end of what arrived — or the element stops just short
  // of it for want of more, or is somewhere no audio exists — show the error.
  // Paused with audio still ahead is left alone.
  private checkCutShort(): void {
    const audio = this.audioPlayer;
    if (!audio || this.cutShortError === null) return;
    // Audio that arrived but is not buffered right now (a rewind in a long
    // clip) is on its way back, not missing (RT-129)
    if (audio.dataset.arrived && !audio.ended && audio.currentTime < arrivedEnd(audio) - STARVED_AHEAD_S) return;
    const ahead = bufferedAhead(audio);
    if (ahead > PLAYED_OUT_S && !(this.starvedSince > 0 && ahead < STARVED_AHEAD_S)) return;
    this.endCutShort();
  }

  // No more audio is coming for this clip: what arrived is all there is. Its
  // length is the total (not "Calculating…" for good), and nothing is loading.
  private showCutShortLength(): void {
    const audio = this.audioPlayer;
    const end = audio ? arrivedEnd(audio) : 0;
    if (end > 0) {
      this.currentState.duration = end;
      this.currentState.isLoading = false;
      this.updateTimeDisplay();
      this.updateProgress();
      this.updatePlayerContent();
    }
    this.updateDownloadButton(); // there will be no download
  }

  private endCutShort(): void {
    const copy = this.cutShortError ?? undefined;
    this.rememberPlace(); // where the audio ran out
    // The interceptor kept the element for the play-out; have it removed now
    const requestId = this.audioPlayer?.dataset.requestId;
    if (requestId) {
      window.postMessage({ source: MESSAGE_SOURCE, type: 'CANCEL_PLAYBACK', requestId }, window.location.origin);
    }
    this.resetToInitialState();
    this.showPlayerDisabled();
    this.failLoading(copy);
  }

  // Per clip: forget the previous clip's stall and wait state
  private resetPlaybackWatch(): void {
    this.cutShortError = null;
    this.starvedSince = 0;
    this.lastBufferedEnd = 0;
    this.bufferGrewAt = 0;
    this.warnedStalled = false;
    this.stopLoadingWatch();
    this.setNotice(null, true);
  }

  // The interceptor creates the element and sets its blob URL before it posts
  // COMPLETED, so the element is there now. Bind only the element stamped
  // with this request: an older or foreign element must never take over.
  private bindCompletedAudio(requestId: string): void {
    const audio = document.getElementById(AUDIO_ELEMENT_ID) as HTMLAudioElement | null;
    // The interceptor always produces a blob: URL. Refuse anything else, so a
    // page script squatting on our element id with an arbitrary remote src
    // can't get our player bound to it (defense-in-depth; see red-team notes)
    if (!audio || audio.dataset.requestId !== requestId || !audio.src.startsWith('blob:')) {
      warn('the downloaded clip was not where expected; the player could not attach to it');
      this.failLoading(this.failureCopy(undefined, false, null, { stage: 'playback', cause: 'not-attached' }));
      return;
    }
    this.pendingRequestId = null;
    this.stopLoadingWatch();
    this.setNotice(null); // "Still waiting": it answered
    this.hijackAudioElement(audio);
    // Play/pause pressed while it loaded: honour it now
    if (this.pauseWhenBound) audio.pause();
    this.pauseWhenBound = false;
    this.autoAdvancing = false;
    this.startedAfterFailure = false; // it did start
  }

  private hijackAudioElement(originalAudio: HTMLAudioElement): void {
    debugLog('[ChatGPT Read Aloud Controller]: Taking control of ChatGPT audio element');

    // Store reference to the original audio without modifying it
    this.audioPlayer = originalAudio;

    // Reset state for new audio
    this.currentState.hasError = false;
    this.currentState.errorMessage = '';
    this.currentState.isLoading = true;
    // A streaming clip is downloadable once complete (finishStreaming)
    this.currentState.audioUrl = isStreaming(this.audioPlayer)
      ? null
      : (this.audioPlayer.dataset.downloadUrl ?? this.audioPlayer.src);

    // Each clip starts with the user's remembered speed and volume
    const prefs = loadPrefs();
    this.currentState.volume = prefs.volume;
    this.currentState.isMuted = prefs.muted;
    this.audioPlayer.volume = prefs.volume;
    this.audioPlayer.muted = prefs.muted;
    this.updateVolumeDisplay();
    this.setPlaybackSpeed(prefs.speed, false);

    // Set up our event listeners WITHOUT disrupting the original element
    this.setupAudioEventsNonDestructive();

    this.updateDownloadButton();
    if (!this.autoAdvancing) this.recordPlayForRating();
    this.bindMediaSession();
    this.updateReplyButtons();

    // Enable our custom player (it should already be visible from the immediate show)
    if (this.playerUI?.classList.contains('disabled')) {
      this.showPlayer(); // This removes disabled state and keeps visible
    } else if (!this.playerUI?.classList.contains('visible')) {
      this.showPlayer(); // Fallback in case immediate show didn't work
    }
    this.updatePlayerContent();

    debugLog(
      '[ChatGPT Read Aloud Controller]: Monitoring audio element with src:',
      this.audioPlayer.src,
    );

    // The interceptor already started playback; if autoplay was blocked the
    // user can press play in our UI

    // Follow along while streaming (behind the flag): start the incremental
    // aligner now, so the highlight can appear before the clip completes.
    if (isStreaming(this.audioPlayer)) this.pumpStreamFollow();

    // The interceptor started this clip at the place a failure left
    this.resumedToSay = this.audioPlayer.dataset.resumed === 'true' && this.resumePlace !== null;
  }

  private setupAudioEventsNonDestructive(): void {
    if (!this.audioPlayer) return;

    debugLog('[ChatGPT Read Aloud Controller]: Setting up non-destructive audio monitoring');

    // Capture the element these listeners belong to, so a handler firing after
    // a newer read-aloud has replaced the session can't act on the wrong state
    const boundAudio = this.audioPlayer;

    // Set up a polling mechanism to track audio state
    this.startAudioStatePolling();

    // Add minimal event listeners that won't conflict
    this.audioPlayer.addEventListener(
      'loadedmetadata',
      () => {
        if (this.audioPlayer !== boundAudio || isStreaming(boundAudio)) return;
        const duration = this.audioPlayer!.duration;
        debugLog('[ChatGPT Read Aloud Controller]: Audio metadata loaded, duration:', duration);
        if (duration && isFinite(duration) && duration > 0) this.markLoaded(duration);
      },
      { passive: true },
    );

    // A real decode or playback error on the clip we're bound to (e.g. the Blob
    // path on an uncommon Chromium build). Without this the player would sit on
    // "Calculating…" and an Autoplay chain would stall silently (RT-81). Skip:
    //  - a streaming clip, so a mid-stream decode error lets the interceptor
    //    swap in the full clip silently (it keeps playing, no error state).
    //    The interceptor's own listener runs first and swaps the src, which
    //    clears the element's error, so only an error with nothing left to
    //    fall back to gets past the checks below;
    //  - an element with no MediaError (a src cleared on close, not a decode
    //    error), or one already replaced by a newer clip.
    this.audioPlayer.addEventListener(
      'error',
      () => {
        if (this.audioPlayer !== boundAudio || !boundAudio.error) return;
        // (a clip whose download broke off has no full clip coming, RT-96)
        if (isStreaming(boundAudio) && this.cutShortError === null) return;
        if (!boundAudio.getAttribute('src')) return;
        warn(`audio playback failed (media error ${boundAudio.error.code ?? '?'})${versionTag()}`);
        this.autoAdvancing = false;
        if (this.cutShortError !== null) {
          this.endCutShort();
          return;
        }
        // The interceptor has dropped this clip, and ChatGPT holds only our
        // silent copy of it, so another click would play nothing: say what
        // does bring it back (RT-99).
        const code = Number(boundAudio.error.code);
        this.handleAudioError(
          t('pClipUnplayable', "This clip couldn't be played. Reload the page to hear it again."),
          null,
          detailsLine(null, { stage: 'playback', cause: `media-error-${code >= 1 && code <= 4 ? code : 0}` }),
        );
        this.afterFailure(); // nothing is playing here any more (RT-112)
      },
      { passive: true },
    );

    // Playback ran out of audio, and resumed (RT-97). "stalled" is the network
    // side of the same thing; both only count while almost nothing is buffered
    // ahead (see updateBuffering).
    const onStarved = (): void => {
      if (this.audioPlayer === boundAudio) this.onStarved();
    };
    this.audioPlayer.addEventListener('waiting', onStarved, { passive: true });
    this.audioPlayer.addEventListener('stalled', onStarved, { passive: true });
    this.audioPlayer.addEventListener(
      'playing',
      () => {
        if (this.audioPlayer !== boundAudio) return;
        if (this.currentState.hasError) this.clearError(); // it can play after all: give the controls back (RT-135)
        this.starvedSince = 0;
        this.updateBuffering();
      },
      { passive: true },
    );
    // Bound after it had already run dry (its "waiting" fired before we were
    // listening): some data, but not enough to play on
    if (!boundAudio.paused && boundAudio.readyState > 0 && boundAudio.readyState < 3) this.onStarved();

    // A user seek cancels a reconcile hold (design E): the held streaming
    // sentence should give way to wherever they jumped.
    this.audioPlayer.addEventListener(
      'seeking',
      () => {
        if (this.audioPlayer !== boundAudio) return;
        this.reconcileHoldIndex = -1;
      },
      { passive: true },
    );

    this.audioPlayer.addEventListener(
      'ended',
      () => {
        if (this.audioPlayer !== boundAudio) return;
        // A clip whose download broke off did not reach the reply's end, even
        // if the element says it ended: show the error, never the next reply
        // (RT-96). (Its stream is left open, so this should not fire at all.)
        if (this.cutShortError !== null) {
          this.endCutShort();
          return;
        }
        this.currentState.isPlaying = false;
        this.updatePlayPauseButton();
        this.forgetResumePlace(); // read to its end
        debugLog('[ChatGPT Read Aloud Controller]: Audio playback ended');
        // Continuous listening: the next reply in page order, or the reply
        // queued while this clip played (continueAfterEnding). If nothing
        // starts, fall through to closing below.
        const stillEnded = (): boolean => this.audioPlayer === boundAudio && boundAudio.ended;
        // The reply we clicked should have started by now
        const watchAdvance = (): void => {
          setTimeout(() => {
            if (stillEnded()) this.advanceFailed(boundAudio);
          }, ADVANCE_TIMEOUT_MS);
        };
        // Auto-hide player when done — unless a newer read-aloud has started
        // in the meantime (stopAudio would revoke the new clip's blob)
        const closeSoon = (): void => {
          setTimeout(() => {
            if (!stillEnded()) return;
            // A reply that finished generating during this last second was
            // queued behind the ended clip: read it instead of closing (RT-103)
            if (loadPrefs().continuous && this.startQueuedReply()) watchAdvance();
            else this.stopAudio(true, true);
          }, 1000);
        };
        const goOn = (): void => {
          if (this.searchNextReply(boundAudio, (started) => (started ? watchAdvance() : closeSoon()))) return;
          if (this.nextReplyOutOfReach()) return this.waitForPage(stillEnded, goOn);
          if (this.continueAfterEnding(true)) return watchAdvance();
          closeSoon();
        };
        goOn();
      },
      { passive: true },
    );

    // Start monitoring immediately if metadata is already loaded and valid
    // (a streaming clip's duration keeps growing until it completes)
    const duration = this.audioPlayer.duration;
    if (duration && isFinite(duration) && duration > 0 && !isStreaming(this.audioPlayer)) {
      this.markLoaded(duration);
    } else {
      debugLog('[ChatGPT Read Aloud Controller]: Initial duration not ready:', duration);
      this.currentState.isLoading = true;
      // A clip bound while it streams in is already playing: the ±10 s skips
      // and the speed menu all act on currentTime/playbackRate, so enable them
      // now rather than leaving them greyed out until the stream completes
      // (RT-77). Back-skip needs no duration; forward-skip, with no final
      // duration yet, moves within the buffered range (P2-2); the absolute
      // click-seek still self-guards on a finite duration and no-ops safely at
      // the live edge.
      if (isStreaming(this.audioPlayer)) this.enableDurationDependentControls();
    }

    // Update UI to show appropriate state
    this.updatePlayerContent();
  }

  private startAudioStatePolling(): void {
    // Only one polling loop at a time (a new read-aloud replaces the old audio)
    if (this.pollIntervalId !== null) {
      clearInterval(this.pollIntervalId);
    }
    // Poll audio state every 100ms to keep our UI in sync
    const pollInterval = window.setInterval(() => {
      if (!this.audioPlayer || !this.playerUI?.classList.contains('visible')) {
        clearInterval(pollInterval);
        if (this.pollIntervalId === pollInterval) this.pollIntervalId = null;
        return;
      }

      this.maintainSeekMap();
      this.refreshFollowButton(); // flips loading -> unavailable once PAUSES times out (RT-84)
      this.updateSentenceHighlight();
      this.stepReturn(); // finish a "Back to reading" the user asked for
      this.updateAutoScroll(); // follow the spoken sentence; manage the chip
      this.checkAutoReadLockIdle(); // release the cross-tab lock if left paused too long
      this.updateBuffering(); // "Buffering…", and a broken download playing out
      if (!this.audioPlayer) return; // that clip just ended in an error
      // Resumed, and no longer waiting for the audio to reach the place
      if (this.resumedToSay && this.notice === null && this.starvedSince === 0) this.sayResumed();

      // Update current time and progress (with validation)
      const currentTime = this.audioPlayer.currentTime;
      if (isFinite(currentTime) && currentTime >= 0) {
        this.currentState.currentTime = currentTime;
        this.updateProgress();
        this.updateTimeDisplay();
      }

      // Update play/pause state
      const wasPlaying = this.currentState.isPlaying;
      this.currentState.isPlaying = !this.audioPlayer.paused;

      if (wasPlaying !== this.currentState.isPlaying) {
        this.updatePlayPauseButton();
        debugLog(
          '[ChatGPT Read Aloud Controller]: Audio state changed to:',
          this.currentState.isPlaying ? 'playing' : 'paused',
        );
      }

      // Update duration if it changes and becomes valid
      const duration = this.audioPlayer.duration;
      if (
        duration &&
        isFinite(duration) &&
        duration > 0 &&
        this.currentState.duration !== duration &&
        !isStreaming(this.audioPlayer)
      ) {
        debugLog(
          '[ChatGPT Read Aloud Controller]: Duration updated from',
          this.currentState.duration,
          'to',
          duration,
        );
        this.markLoaded(duration);
      }
    }, 100);
    this.pollIntervalId = pollInterval;
  }

  // The streamed clip finished downloading: offer it for download and take
  // its final duration (the poll also catches a later duration change)
  private finishStreaming(): void {
    if (!this.audioPlayer) return;
    this.currentState.audioUrl = this.audioPlayer.dataset.downloadUrl ?? this.audioPlayer.src;
    this.updateDownloadButton();
    const duration = this.audioPlayer.duration;
    if (duration && isFinite(duration) && duration > 0) this.markLoaded(duration);
  }

  // The clip's duration is known: leave the loading state. One place, so every
  // path that learns the duration (event, bind, poll) also redraws the UI —
  // the metadata event can fire before or after we bind, depending on timing.
  private markLoaded(duration: number): void {
    this.currentState.duration = duration;
    this.currentState.isLoading = false;
    if (!this.loadedAt) this.loadedAt = Date.now(); // for the Follow button's PAUSES timeout (RT-84)
    this.updateTimeDisplay();
    this.updateProgress();
    this.updatePlayerContent();
    this.enableDurationDependentControls();
    this.scheduleCollapse(); // playing now: fold away unless the user is on it
    this.buildSeekMap();
    this.checkClipLength(duration);
  }

  // Whether the current clip's timeline is only approximate: a clip that fell
  // back from the stream to the full Blob, which the interceptor marks on the
  // element. Absolute pause times don't line up with it, so the seek map and
  // phrase snapping are off (RT-89).
  private approximate(): boolean {
    return this.audioPlayer?.dataset.approximate === 'true';
  }

  // Map the reply's sentences to times in the clip, once the clip is complete
  // and its pauses are known. Off (null) when anything doesn't add up.
  //
  // The reply is anchored by its message id, not by the button node, so the
  // map can be rebuilt after ChatGPT remounts the reply or after a switch away
  // and back (RT-73). When the reply is eligible but not currently in the DOM
  // (a chat switch during the download), seekMapWanted is kept so the poll
  // retries; when there can be no map (Follow along off, approximate timeline,
  // code/table/math, timing refused) it is cleared so the poll gives up.
  private buildSeekMap(): void {
    // The sentence the streaming map was showing, captured before anything
    // clears it, so the reconcile can hold it until the final map catches up (E).
    const shownBefore = this.highlighted;
    // Streaming follow-along (design E): the clip has finished downloading but
    // its final PAUSES has not arrived yet. Keep the streaming map alive so the
    // highlight does not blink off in the gap; the final PAUSES rebuilds here
    // with pausesKnown set and reconciles below.
    if (this.streamAligner && this.seekMap && !this.pausesKnown && streamFollowEnabled() && loadPrefs().followAlong) {
      return this.refreshFollowButton();
    }
    // We are (re)building the finished-clip map now, so the streaming aligner is
    // done. Snapshot what the reconcile needs, then clear it, so every early
    // return below drops the stale aligner (design nit).
    const streamed = this.streamSentences;
    const streamAligner = this.streamAligner;
    this.clearStreamFollow();
    this.seekMap = null;
    this.seekMapWanted = null;
    this.clearSentenceHighlight();
    const audio = this.audioPlayer;
    const source = this.currentSource;
    if (!loadPrefs().followAlong) return this.refreshFollowButton();
    if (this.approximate()) {
      debugLog('[ChatGPT Read Aloud Controller]: no seek map (approximate timeline)');
      return this.refreshFollowButton();
    }
    if (!audio || isStreaming(audio) || !this.pauses.length || !source) {
      debugLog('[ChatGPT Read Aloud Controller]: no seek map (not ready: audio/streaming/pauses/source)');
      return this.refreshFollowButton();
    }
    const duration = audio.duration;
    if (!Number.isFinite(duration) || duration <= 0) return this.refreshFollowButton();
    const id = source.messageId ?? (source.button.isConnected ? messageIdOf(replyForButton(source.button)) : null);
    if (!id) {
      // A clicked clip whose reply we can't identify: ChatGPT may have renamed
      // the message-id attribute (RT-68). One line per clip, not per poll.
      if (!this.warnedNoReply) {
        this.warnedNoReply = true;
        warn('could not find the reply for this clip; Follow along is off (ChatGPT may have changed the message-id attribute)');
      }
      return this.refreshFollowButton();
    }
    // We have a stable anchor: keep trying to (re)build it across remounts.
    this.seekMapWanted = { ...id, page: source.page };
    const root = findReplyById(id);
    if (!root) {
      // The reply isn't in the DOM right now (e.g. switched away mid-download):
      // keep seekMapWanted so the poll rebuilds when it comes back.
      debugLog('[ChatGPT Read Aloud Controller]: reply not in the DOM yet; will retry');
      return this.refreshFollowButton();
    }
    if (root.querySelector('pre, table, .katex')) {
      debugLog('[ChatGPT Read Aloud Controller]: no seek map (code, table or math reply)');
      this.seekMapWanted = null; // read too differently: no map, stop retrying
      this.seekMapRetries = 0;
      return this.refreshFollowButton();
    }
    const { text, spans } = readReplyText(root);
    const cache = this.sentenceCache;
    const sameClip = !!cache && cache.id.attr === id.attr && cache.id.value === id.value;
    // A remount can be seen mid-render: if we have this clip's text cached and
    // the DOM now reads differently, it is probably still settling. Keep
    // seekMapWanted and retry — through the first SEEK_REBUILD_QUICK polls and
    // then ~1/s up to SEEK_REBUILD_RETRIES in all (~10 s), so a slow re-render
    // doesn't get a wrong map built at the one-second mark (RT-73/#6, C3). But
    // build as soon as the text stops changing between polls, so a genuine,
    // already-settled change (or a transient one that has stabilised) rebuilds
    // at once rather than waiting out the whole budget.
    if (sameClip && cache!.text !== text) {
      const settled = this.seekMapSettleText === text;
      this.seekMapSettleText = text;
      if (!settled && this.seekMapRetries < SEEK_REBUILD_RETRIES) {
        this.seekMapRetries++;
        debugLog('[ChatGPT Read Aloud Controller]: reply text still settling; will retry');
        return this.refreshFollowButton();
      }
    }
    this.seekMapRetries = 0;
    this.seekMapSettleText = null;
    // A number/URL-heavy reply does not align by text (RT-91): no map. Log the
    // measured digit/URL share that tipped the decision (C5).
    const share = textSeekShare(text);
    if (share > SEEK_SYMBOLIC_MAX) {
      debugLog(
        `[ChatGPT Read Aloud Controller]: no seek map (number/URL-heavy reply: ${Math.round(
          share * 100,
        )}% digits/URLs, over ${Math.round(SEEK_SYMBOLIC_MAX * 100)}%)`,
      );
      this.seekMapWanted = null;
      return this.refreshFollowButton();
    }
    // Reuse the cached alignment only when every input is unchanged, comparing
    // the pause array by identity rather than its length (RT-91/#9)
    let sentences: Sentence[] | null;
    if (sameClip && cache!.duration === duration && cache!.pauses === this.pauses && cache!.text === text) {
      sentences = cache!.sentences;
    } else {
      sentences = timeSentences(text, duration, this.pauses);
      this.sentenceCache = { id, duration, pauses: this.pauses, text, sentences };
    }
    if (sentences) {
      // Reconcile with the streaming map this clip was showing (design E): if
      // the final map would move the highlight backward, hold the shown sentence
      // until playback catches up (while it is <= RECONCILE_HOLD_MS ahead). Log
      // the per-clip diagnostics once. Then swap the map and repaint in the same
      // tick, so the highlight never blinks off between maps.
      if (streamAligner && streamed) this.reconcileFinalMap(sentences, shownBefore, streamed, streamAligner);
      this.seekMap = { root, spans, sentences, messageId: id };
      // Repaint now so the highlight never blinks off between maps. NOT forced:
      // a forced recompute would cancel the reconcile hold this call just set
      // (force is for user seeks). highlighted was cleared to -1 above, so the
      // paint happens anyway.
      this.updateSentenceHighlight();
      this.onSeekMapAvailable();
    } else {
      debugLog('[ChatGPT Read Aloud Controller]: no seek map (sentence timing did not add up)');
      this.seekMapWanted = null; // timing refused: no map, stop retrying
    }
    this.refreshFollowButton();
  }

  // Compare the final map with the streaming map that was on screen, set the
  // reconcile hold if the final would jump the highlight backward, and log the
  // per-clip streaming diagnostics once (design E).
  private reconcileFinalMap(finalSentences: Sentence[], shown: number, streamed: Sentence[], aligner: StreamAligner): void {
    if (streamed.length !== finalSentences.length) return;
    this.reconcileHoldIndex = -1;
    if (shown > 0 && shown < finalSentences.length && streamed[shown]?.decided !== false) {
      const audio = this.audioPlayer;
      const now = audio ? audio.currentTime : 0;
      let finalIndex = 0;
      finalSentences.forEach((s, i) => {
        if (s.time <= now + 0.05) finalIndex = i;
      });
      // Hold only if the final would step the highlight back AND playback will
      // reach the shown sentence's final start within RECONCILE_HOLD_MS — else
      // the streaming map was simply wrong, so switch at once (design E).
      if (finalIndex < shown && finalSentences[shown].time <= now + RECONCILE_HOLD_MS / 1000) {
        this.reconcileHoldIndex = shown;
        debugLog('[ChatGPT Read Aloud Controller]: reconcile hold — final map is behind the shown sentence', { shown, finalIndex });
      }
    }
    if (!this.streamMetricsLogged) {
      this.streamMetricsLogged = true;
      let frozen = 0;
      let close = 0;
      streamed.forEach((s, i) => {
        if (i > 0 && s.decided !== false && !Number.isNaN(s.time)) {
          frozen++;
          if (Math.abs(s.time - finalSentences[i].time) <= 0.5) close++;
        }
      });
      const m = aligner.metrics();
      debugLog('[ChatGPT Read Aloud Controller]: stream follow metrics', {
        frozenBoundaries: frozen,
        withinHalfSecondOfFinal: frozen ? Math.round((close / frozen) * 100) + '%' : 'n/a',
        timeToFirstHighlightAnalysedS: m.firstDecidedAnalysed,
        lostCount: m.lostCount,
      });
    }
  }

  // Tear down the streaming aligner once the final map takes over (or the clip
  // is gone / failed over to a Blob). Never nulls a live seekMap.
  private clearStreamFollow(): void {
    this.streamAligner = null;
    this.streamSentences = null;
    this.streamText = '';
    this.streamUnsynced = false;
  }

  // Keep the map healthy across ChatGPT re-renders (called from the 100 ms
  // poll, RT-73). Drops a map whose reply node was detached, and rebuilds it —
  // throttled — once the reply is back in the same conversation.
  private maintainSeekMap(): void {
    const map = this.seekMap;
    if (map && !map.root.isConnected) {
      // Detached (remount, or switched away): drop it now so the highlight
      // never sticks to detached nodes and no detached reply DOM is retained
      // through the map.
      this.seekMap = null;
      this.clearSentenceHighlight();
      this.refreshFollowButton();
    }
    // Streaming follow-along: (re)discover the reply and keep the streaming map
    // bound to it across remounts, reusing the aligner's frozen boundaries. Also
    // keep advancing in the COMPLETED→final-PAUSES gap (an aligner still exists
    // and the final pauses have not arrived, design item 7). The final-map
    // rebuild below is for the finished clip once its pauses are known.
    if (
      (this.audioPlayer && isStreaming(this.audioPlayer)) ||
      (this.streamAligner && !this.pausesKnown)
    ) {
      return this.pumpStreamFollow();
    }
    const want = this.seekMapWanted;
    if (!want || this.seekMap) return; // nothing wanted, or already healthy
    if (want.page !== location.pathname) return; // switched away: rebuild on return
    // Throttle the probe to ~1/s while waiting for the reply to come back. While
    // a found reply's text is still settling, run every poll for the first
    // SEEK_REBUILD_QUICK attempts (~1 s), then drop back to ~1/s up to the
    // retry cap (~10 s total) — so a reply that keeps re-rendering gets time to
    // settle before we build from whatever is there (RT-73/#6, C3). Count the
    // attempt before the lookup, so a slow-to-return reply is probed ~1/s (#9).
    const settlingQuick = this.seekMapRetries >= 1 && this.seekMapRetries < SEEK_REBUILD_QUICK;
    if (!settlingQuick && Date.now() - this.lastSeekMapAttempt < 1000) return;
    this.lastSeekMapAttempt = Date.now();
    if (!findReplyById(want)) return; // reply not back yet
    this.buildSeekMap();
  }

  // ---- Follow along while the clip streams (design C–F, behind the flag) ----

  // Keep the streaming aligner and its map alive and bound to the live reply.
  // Called from the streaming bind, every PAUSES_PARTIAL, and the poll. Builds
  // the aligner once the reply is identifiable (text gates), rebinds the map
  // after a remount (reusing frozen boundaries), and resets on a text change.
  private pumpStreamFollow(): void {
    if (!streamFollowEnabled() || !loadPrefs().followAlong) return;
    const audio = this.audioPlayer;
    if (!audio || this.approximate() || this.streamRefused) return;
    // Act while the clip streams, or in the COMPLETED→final-PAUSES gap (an
    // aligner exists and the final pauses have not arrived yet, design item 7).
    const streaming = isStreaming(audio);
    if (!streaming && !(this.streamAligner && !this.pausesKnown)) return;
    if (!this.streamAligner) {
      if (!streaming) return;
      // Throttle the reply-discovery DOM probe to ~1/s (design nit).
      if (Date.now() - this.lastStreamProbeAt < 1000) return;
      this.lastStreamProbeAt = Date.now();
      return this.startStreamFollow();
    }
    // Aligner exists and the map is healthy: advance the playhead and repaint
    // (the poll runs this every tick; the DP only re-runs on a partial).
    if (this.seekMap && this.seekMap.root.isConnected) return this.reflectStream();
    const want = this.seekMapWanted;
    if (!want || want.page !== location.pathname) return;
    const root = findReplyById(want);
    if (!root) return;
    const { text } = readReplyText(root);
    if (text !== this.streamText) {
      // The reply text changed under us (I6): start the aligner over.
      this.clearStreamFollow();
      this.startStreamFollow();
      return;
    }
    this.bindStreamMap(root, want);
    this.reflectStream(); // advance the playhead and repaint the rebound map
  }

  // Build the streaming aligner after the text-side gates (design C state 1).
  private startStreamFollow(): void {
    const source = this.currentSource;
    const audio = this.audioPlayer;
    if (!source || !audio) return;
    const id = source.messageId ?? (source.button.isConnected ? messageIdOf(replyForButton(source.button)) : null);
    if (!id) return;
    this.seekMapWanted = { ...id, page: source.page };
    const root = findReplyById(id);
    if (!root) return; // not in the DOM yet; the poll retries
    if (root.querySelector('pre, table, .katex')) return this.refuseStream(); // read too differently
    const { text } = readReplyText(root);
    if (textSeekShare(text) > SEEK_SYMBOLIC_MAX) return this.refuseStream(); // number/URL-heavy
    const parts = splitSentences(text);
    // A remount can be seen mid-render with fewer than two sentences: don't
    // refuse permanently — leave seekMapWanted set and retry (settle like the
    // final path). A genuinely one-sentence reply stays "loading", then the
    // final map resolves it (design nit).
    if (parts.length < 2) return;
    const sentences: Sentence[] = parts.map((p) => ({ start: p.start, end: p.end, time: 0, decided: false }));
    sentences[0].decided = true;
    const weights = parts.map((p) => speechWeight(text.slice(p.start, p.end)));
    this.streamAligner = makeStreamAligner(weights);
    this.streamText = text;
    this.streamSentences = sentences;
    this.streamUnsynced = false;
    this.bindStreamMap(root, id);
    this.refreshStreamAligner();
  }

  // Follow along is unavailable for this streaming clip (a text-side gate), with
  // no waiting (design C state 1 / F).
  private refuseStream(): void {
    this.streamRefused = true;
    this.seekMapWanted = null;
    this.clearStreamFollow();
    this.seekMap = null;
    this.clearSentenceHighlight();
    this.refreshFollowButton();
  }

  // Point the streaming seek map at `root`, re-reading the text-node spans (a
  // remount gives new nodes) while keeping the aligner's frozen sentences.
  private bindStreamMap(root: Element, id: MessageId): void {
    if (!this.streamSentences) return;
    const { spans } = readReplyText(root);
    this.seekMap = { root, spans, sentences: this.streamSentences, messageId: id };
  }

  // On a PAUSES_PARTIAL: feed the aligner the new analysed frontier and all
  // provisional pauses (the DP re-runs here). Throttled to ≤ 1/s unless a new
  // pause ≥ SEEK_PAUSE_MIN_S has closed since the last re-solve (design item 5),
  // so a burst of partials can't re-run the DP many times a second.
  private refreshStreamAligner(): void {
    const aligner = this.streamAligner;
    if (!aligner || !this.streamSentences) return;
    if (this.approximate()) return this.dropStreamOnApproximate();
    const now = Date.now();
    const usableNow = this.provisionalPauses.filter(([s, e]) => e - s >= SEEK_PAUSE_MIN_S).length;
    const newPause = usableNow > this.lastStreamUsablePauses;
    if (!newPause && now - this.lastStreamSolveAt < 1000) return this.reflectStream();
    this.lastStreamSolveAt = now;
    this.lastStreamUsablePauses = usableNow;
    aligner.update(this.provisionalPauses, this.lastPartialTo, this.heardPosition());
    this.reflectStream();
  }

  // Advance the playhead and copy the aligner's times/decided flags onto the
  // live map. Cheap (no DP), so the 100 ms poll runs it every tick to keep the
  // highlight moving with playback between partials (design C states 3–4).
  private reflectStream(): void {
    const aligner = this.streamAligner;
    const sentences = this.streamSentences;
    if (!aligner || !sentences) return;
    if (this.approximate()) return this.dropStreamOnApproximate();
    aligner.advance(this.heardPosition());
    if (aligner.refused) return this.refuseStream();
    const times = aligner.times();
    const decided = aligner.decided();
    const analysed = aligner.available();
    sentences.forEach((s, i) => {
      s.time = times[i];
      s.decided = decided[i];
      s.analysed = analysed[i];
    });
    this.streamUnsynced = aligner.status === 'lost';
    if (this.streamUnsynced) {
      // Lost the pace: clear the highlight but keep the map object (design D
      // state 4), so the auto-scroll hold is preserved. Quiet until the final.
      this.clearSentenceHighlight();
    } else if (aligner.status === 'tracking') {
      this.onSeekMapAvailable(); // coach / seek tip, once per clip
    }
    this.refreshFollowButton();
  }

  // Failed over to a plain Blob mid-stream: the timeline is approximate, so drop
  // the streaming map entirely (design test: failover drops the map).
  private dropStreamOnApproximate(): void {
    this.clearStreamFollow();
    this.seekMap = null;
    this.clearSentenceHighlight();
    this.refreshFollowButton();
  }

  // Alt/Option+click in the reply being read: play from that sentence
  private setupSeekByText(): void {
    document.addEventListener(
      'click',
      (event) => {
        const map = this.seekMap;
        const audio = this.audioPlayer;
        if (!event.altKey || !map || !audio || !map.root.isConnected) return;
        // AltGr is Ctrl+Alt (Windows) and Cmd+Option is a Mac shortcut: neither
        // is a plain Alt/Option+click, so let them through to ChatGPT (RT-75)
        if (event.ctrlKey || event.metaKey) return;
        if (window.getSelection()?.isCollapsed === false) return; // Alt+drag selects text
        if (!map.root.contains(event.target as Node)) return;
        const index = this.sentenceAtPoint(map, event.clientX, event.clientY);
        if (index < 0) return;
        const sentence = map.sentences[index];
        // Alt+click on a link would download it: this click is ours, always —
        // even on a part that has not been analysed yet (design F).
        event.preventDefault();
        event.stopPropagation();
        // Streaming: a sentence is seekable once it has been ANALYSED (has a
        // solved time in the analysed audio), even if the playhead has not
        // reached it yet (design item 1). A part past the analysed frontier is
        // not — never seek there and never queue the jump, just say so (F, I3).
        if (sentence.analysed === false) {
          this.announceNoSeek();
          return;
        }
        // Clamp the seek to inside the analysed audio while streaming (I3).
        const target = this.clampSeekToBuffered(audio, sentence.time);
        if (!Number.isFinite(target)) return; // never seek to a non-finite time
        audio.currentTime = Math.max(0, target);
        if (audio.paused) void audio.play().catch(() => {});
        // Lock through the target so the highlight lands on it now, then repaint.
        this.reflectStream();
        this.updateSentenceHighlight(true);
      },
      { capture: true },
    );
  }

  // Clamp a streaming seek to inside the analysed/decoded audio (I3): the
  // buffered end less a small margin, so a seek never lands past it. Outside a
  // streaming clip the target is returned unchanged.
  private clampSeekToBuffered(audio: HTMLAudioElement, target: number): number {
    if (!isStreaming(audio)) return target;
    const buffered = audio.buffered;
    const end = buffered && buffered.length ? buffered.end(buffered.length - 1) : this.lastPartialTo;
    return end > 0 ? Math.min(target, end - 0.25) : target;
  }

  // Alt+click (or Next) could not go to a sentence. While the aligner is still
  // getting in sync (acquiring or lost), the audio IS loaded — the part just
  // is not aligned yet — so say "getting in sync"; only once tracking does a
  // target past the analysed frontier mean "that part hasn't loaded yet" (F).
  private announceNoSeek(): void {
    const streaming = !!this.audioPlayer && isStreaming(this.audioPlayer) && streamFollowEnabled();
    const syncing = streaming && this.followState() !== 'active'; // acquiring or lost
    const msg = syncing
      ? t('pFollowSyncing', 'Getting in sync with the voice')
      : t('pFollowNotYetLoaded', "That part hasn't loaded yet");
    this.announce(msg);
    const tip = this.playerUI?.querySelector('.tip') as HTMLElement | null;
    if (tip && !this.holdTip && !this.notice) this.writeTip(tip, [], msg);
  }

  // Holding Alt/Option over the reply previews the sentence a click would play.
  // Guards (RT-75): the preview arms only after Alt is held alone for ~150 ms,
  // so our own Alt+Shift chords and the Windows language switch don't flash it;
  // any other key cancels it; it never arms while an editable element (the
  // composer) has focus; and it ignores Ctrl+Alt (AltGr) and Cmd+Option.
  private setupSeekPreview(): void {
    let pending = false;
    let armed = false; // Alt has been held alone long enough to preview
    let armTimer: ReturnType<typeof setTimeout> | null = null;
    let lastX = 0;
    let lastY = 0;
    const disarm = (): void => {
      armed = false;
      if (armTimer !== null) clearTimeout(armTimer);
      armTimer = null;
    };
    const show = (): void => {
      pending = false;
      const map = this.seekMap;
      if (!armed || !map || !map.root.isConnected || typeof Highlight === 'undefined' || !CSS.highlights) return;
      const index = this.sentenceAtPoint(map, lastX, lastY);
      // No preview over a streaming part that has not been analysed yet (F) —
      // analysed parts preview even before the playhead reaches them (item 1).
      const range = index >= 0 && map.sentences[index].analysed !== false ? this.rangeFor(map, map.sentences[index]) : null;
      if (range) CSS.highlights.set(PREVIEW_HIGHLIGHT, new Highlight(range));
      else this.clearPreview();
    };
    const schedule = (): void => {
      if (pending) return;
      pending = true;
      requestAnimationFrame(show); // at most once a frame
    };
    document.addEventListener(
      'mousemove',
      (event) => {
        lastX = event.clientX;
        lastY = event.clientY;
        // Alt released between key events (e.g. a focus change ate the keyup):
        // disarm so a later move doesn't preview without Alt held (#8)
        if (!event.altKey) {
          disarm();
          return this.clearPreview();
        }
        // AltGr (Ctrl+Alt) and Cmd+Option are not a plain Alt/Option hover
        if (!armed || event.ctrlKey || event.metaKey || !this.seekMap) return this.clearPreview();
        schedule();
      },
      { passive: true },
    );
    // Arm on Alt held alone; cancel on release, any other key, or losing focus.
    // Capture, so a page/composer handler that stops the event can't keep us
    // from cancelling (#8).
    document.addEventListener(
      'keydown',
      (event) => {
        if (event.key === 'Alt' && !event.repeat && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
          if (armed || armTimer !== null || !this.seekMap || isEditableTarget(document.activeElement)) return;
          armTimer = setTimeout(() => {
            armTimer = null;
            armed = true;
            schedule();
          }, 150);
        } else if (event.key !== 'Alt') {
          // Any other key (e.g. the Shift of Alt+Shift+J) cancels the preview
          disarm();
          this.clearPreview();
        }
      },
      { capture: true },
    );
    document.addEventListener(
      'keyup',
      (event) => {
        if (event.key === 'Alt' || event.key === 'AltGraph') {
          disarm();
          this.clearPreview();
        }
      },
      { capture: true },
    );
    const cancel = (): void => {
      disarm();
      this.clearPreview();
    };
    window.addEventListener('blur', cancel);
    // A tab switch or minimise never delivers a keyup: drop the armed state (#8)
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) cancel();
    });
  }

  private clearPreview(): void {
    if (typeof CSS !== 'undefined') CSS.highlights?.delete(PREVIEW_HIGHLIGHT);
  }

  private sentenceAtPoint(map: SeekMap, x: number, y: number): number {
    const range = document.caretRangeFromPoint?.(x, y);
    if (!range) return -1;
    const span = map.spans.find((s) => s.node === range.startContainer);
    if (!span) return -1;
    const offset = span.start + range.startOffset;
    let index = -1;
    map.sentences.forEach((sentence, i) => {
      if (sentence.start <= offset) index = i;
    });
    return index;
  }

  // Tint the sentence being spoken (CSS Custom Highlight API: no DOM changes)
  private updateSentenceHighlight(force = false): void {
    const map = this.seekMap;
    const audio = this.audioPlayer;
    if (!map || !audio || typeof Highlight === 'undefined' || !CSS.highlights) return;
    // Streaming: the aligner lost the pace — show nothing (map kept for the
    // auto-scroll hold, design D state 4).
    if (this.streamUnsynced) {
      if (this.highlighted !== -1) this.clearSentenceHighlight();
      return;
    }
    const now = audio.currentTime + 0.05;
    // The last sentence at/before the playhead that is decided. A streaming
    // sentence past the analysed/confident frontier (decided === false) is
    // never crossed (design B/F, I3), so the highlight holds behind it. Starts
    // at -1: while a streaming clip is still acquiring the pace, no sentence is
    // decided, so nothing is highlighted at all (design F).
    let index = -1;
    map.sentences.forEach((sentence, i) => {
      if (sentence.time <= now && sentence.decided !== false) index = i;
    });
    if (index < 0) {
      if (this.highlighted !== -1) this.clearSentenceHighlight();
      return;
    }
    // During playback the highlight only ever advances (I2): streaming frozen
    // times are monotonic, so the computed index never drops on its own. The one
    // case it could is the final map replacing the streaming map with the
    // playhead in an earlier final sentence — hold the shown one until the final
    // index catches up to it (design E). A deliberate recompute (a seek,
    // force=true) cancels the hold, as does the audio's `seeking` event.
    if (this.reconcileHoldIndex >= 0) {
      if (force || index >= this.reconcileHoldIndex) this.reconcileHoldIndex = -1; // caught up / seek
      else index = this.reconcileHoldIndex;
    }
    if (index === this.highlighted && !force) return;
    this.highlighted = index;
    const range = this.rangeFor(map, map.sentences[index]);
    if (range) {
      CSS.highlights.set(SENTENCE_HIGHLIGHT, new Highlight(range));
    } else if (map.root.isConnected) {
      // The root is still attached but its text nodes changed under us (a
      // remount that kept the holder): drop the map so the poll rebuilds the
      // spans from the current DOM (RT-73/#6).
      this.seekMap = null;
      this.clearSentenceHighlight();
    }
  }

  private rangeFor(map: SeekMap, sentence: Sentence): Range | null {
    const locate = (offset: number): [Text, number] | null => {
      let found: TextSpan | null = null;
      for (const span of map.spans) {
        if (span.start <= offset) found = span;
        else break;
      }
      return found ? [found.node, Math.min(found.node.data.length, offset - found.start)] : null;
    };
    const start = locate(sentence.start);
    const end = locate(sentence.end);
    if (!start || !end || !start[0].isConnected || !end[0].isConnected) return null;
    const range = document.createRange();
    range.setStart(...start);
    range.setEnd(...end);
    return range;
  }

  private clearSentenceHighlight(): void {
    this.highlighted = -1;
    this.clearPreview();
    if (typeof CSS !== 'undefined') CSS.highlights?.delete(SENTENCE_HIGHLIGHT);
  }

  // ---- Auto-scroll: keep the spoken sentence in view (part of Follow along) ----

  // User-scroll signals that pause auto-scroll. All passive, capture, and never
  // preventDefault — ChatGPT's own scrolling is untouched. Scoped to the tracked
  // conversation scroller (RT fix 7) so scrolling the sidebar, the composer or
  // our own pill never counts.
  private setupAutoScroll(): void {
    const opts = { capture: true, passive: true } as const;
    const inScroller = (target: EventTarget | null): boolean => {
      const scroller = this.currentScroller;
      const node = target as Node | null;
      return !!scroller && !!node && scroller.contains(node) && !this.inPlayer(node);
    };
    const pointerScroll = (e: Event): void => {
      const target = e.target as Node | null;
      // Before the map exists there is no tracked scroller yet: any wheel/touch
      // on the page (not the player, not an editable) counts
      const early = !this.currentScroller && !this.inPlayer(target) && !isEditableTarget(target);
      if (inScroller(e.target) || early) this.onUserScrollIntent();
    };
    window.addEventListener('wheel', pointerScroll, opts);
    window.addEventListener('touchstart', pointerScroll, opts);
    window.addEventListener('touchmove', pointerScroll, opts);
    // Scroll keys: only when focus is on the page (not the player, not an
    // editable such as the composer, not another scroll region like the sidebar).
    document.addEventListener(
      'keydown',
      (event) => {
        const scrollKeys = ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ', 'Spacebar'];
        if (!scrollKeys.includes((event as KeyboardEvent).key)) return;
        const target = event.target as Node | null;
        if (this.inPlayer(target) || isEditableTarget(target)) return;
        const active = (target as Element | null) ?? document.activeElement;
        const scroller = this.currentScroller;
        if (
          active &&
          scroller &&
          active !== document.body &&
          active !== document.documentElement &&
          !scroller.contains(active)
        ) {
          return; // the keys would scroll some other region (e.g. the sidebar)
        }
        this.onUserScrollIntent();
      },
      opts,
    );
    // Scrollbar drag / momentum: a scroll on the tracked scroller that is not our
    // own in-flight animation (RT fix 4 & 7).
    document.addEventListener(
      'scroll',
      (e) => {
        if (e.target !== this.currentScroller && e.target !== document) return;
        // While returning to the sentence, ChatGPT restores messages and moves
        // the page; only a scrollbar drag here is the user (wheel, touch and
        // keys are caught above).
        if ((this.returning || this.replySearch) && !this.scrollPointerDown) return;
        if (Date.now() < this.jumpedUntil && !this.scrollPointerDown) return; // bringIntoView's own jump
        // Our own scroll animates toward a known target; ignore only the events
        // that land on that path. A position our animation doesn't explain (the
        // page jumped, or the user scrolled during our flight) is theirs, so
        // following holds (1.7.0 review P3).
        if (this.autoScrolling) {
          if (this.isOwnScrollPosition()) return;
          // Off our path, but the scroller's content height changed since the
          // flight began: a layout shift (scroll anchoring, a late image) moved
          // the view, not the user. Cancel our now-stale glide and let the next
          // poll re-aim, instead of holding following forever. Real streaming
          // growth is still caught by the generating/growth gate (P2-1).
          const scroller = this.inFlightScroller();
          if (scroller && scroller.scrollHeight !== this.autoScrollStartHeight) {
            this.cancelAutoScroll();
            return;
          }
        }
        this.onUserScrollIntent();
      },
      opts,
    );
    // A primary pointer button held down outside the player (scrollbar drag,
    // text-selection drag): hold following until it is released (RT fix 3). Only
    // the primary button, and cleared defensively so the flag can't get stuck.
    window.addEventListener(
      'pointerdown',
      (e) => {
        if ((e as PointerEvent).button === 0 && !this.inPlayer(e.target as Node | null)) this.scrollPointerDown = true;
      },
      opts,
    );
    const pointerUp = (): void => {
      this.scrollPointerDown = false;
    };
    window.addEventListener('pointerup', pointerUp, opts);
    window.addEventListener('pointercancel', pointerUp, opts);
    window.addEventListener('contextmenu', pointerUp, opts);
    window.addEventListener('blur', pointerUp, opts);
    document.addEventListener('selectionchange', () => (this.lastSelectionChangeAt = Date.now()), opts);
    // A pointermove with no buttons down means the release was missed (e.g. it
    // happened off-window): clear the stuck flag.
    window.addEventListener(
      'pointermove',
      (e) => {
        if ((e as PointerEvent).buttons === 0) this.scrollPointerDown = false;
      },
      opts,
    );
  }

  private inPlayer(node: Node | null): boolean {
    return !!node && !!this.playerUI && (this.playerUI === node || this.playerUI.contains(node));
  }

  // The user scrolled: cancel any in-flight auto-scroll so we never fight them,
  // and start the nudge suspension. The poll promotes it to an indefinite hold
  // if the sentence has gone off screen (owner 2026-12-07).
  private onUserScrollIntent(): void {
    if (this.replySearch) this.finishReplySearch(null); // the user took over the page
    if (!loadPrefs().followAlong) return;
    this.returning = null; // the user took over: stop searching
    // No map, or a streaming map with nothing highlighted yet (acquiring): a
    // scroll arms scrolledBeforeMap so the map arriving never jumps the page
    // the user moved (design item 4).
    if (!this.seekMap || this.highlighted < 0) {
      if (this.audioPlayer) this.scrolledBeforeMap = true;
      return;
    }
    this.cancelAutoScroll();
    this.autoScrollSuspendedUntil = Date.now() + AUTOSCROLL_SUSPEND_MS;
  }

  private reducedMotion(): boolean {
    return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
  }

  // ChatGPT is generating: its own scroll-to-bottom owns the page, so we hold.
  // The stop-generating control is the primary signal; if it is ever renamed we
  // still fail open while the scroll container keeps growing (RT fix 6).
  private isChatGptGenerating(scroller: Element): boolean {
    if (this.chatGptGenerating()) return true;
    const h = scroller.scrollHeight;
    if (this.lastScrollHeight && h > this.lastScrollHeight + AUTOSCROLL_GROWTH_PX) {
      this.scrollHeightGrewAt = Date.now();
    }
    this.lastScrollHeight = h;
    return this.scrollHeightGrewAt > 0 && Date.now() - this.scrollHeightGrewAt < AUTOSCROLL_GROWTH_HOLD_MS;
  }

  // The reply's nearest scrollable ancestor (ChatGPT's own scroll container), or
  // null when there is none. We never scroll the window (RT low).
  private scrollContainerFor(element: Element): Element | null {
    for (let node = element.parentElement; node; node = node.parentElement) {
      if (node === document.body || node === document.documentElement) break;
      const overflowY = getComputedStyle(node).overflowY;
      if (
        (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') &&
        node.scrollHeight > node.clientHeight
      ) {
        return node;
      }
    }
    return null;
  }

  // The scroller's visible area minus the overlays that cover it: our own pill
  // (fixed near the top) and ChatGPT's sticky composer at the bottom (RT fix 10).
  private usableView(scroller: Element): { top: number; bottom: number } {
    const r = scroller.getBoundingClientRect();
    let top = r.top;
    let bottom = r.bottom;
    const cx = r.left + r.width / 2;
    const pill = this.playerUI;
    if (pill && pill.classList.contains('visible')) {
      const p = pill.getBoundingClientRect();
      const overlapsX = p.left < r.right && p.right > r.left;
      if (overlapsX && p.bottom > top && p.top <= top + Math.max(40, p.height)) top = Math.max(top, p.bottom);
    }
    const bottomSticky = this.stickyOverlayAt(cx, bottom - 2, scroller);
    if (bottomSticky) {
      const s = bottomSticky.getBoundingClientRect();
      if (s.top > top && s.top < bottom) bottom = s.top;
    }
    return { top, bottom };
  }

  // A sticky/fixed overlay (e.g. the composer) at a point, searched up to the
  // scroller. Null when the point lands on ordinary (scrolling) content.
  private stickyOverlayAt(x: number, y: number, scroller: Element): Element | null {
    const hit = document.elementFromPoint(x, y);
    for (let n: Element | null = hit; n && n !== scroller; n = n.parentElement) {
      const pos = getComputedStyle(n).position;
      if (pos === 'sticky' || pos === 'fixed') return n;
    }
    return null;
  }

  // Where the spoken sentence sits relative to the scroller's usable area, and
  // how far (clamped to the scroll range, RT fix 2) to bring it to the target
  // line. Null when there is no scroller or the sentence isn't laid out.
  private sentencePlacement(
    range: Range,
    root: Element,
  ): { scroller: Element; delta: number; top: number; inBand: boolean; visible: boolean } | null {
    const scroller = this.scrollContainerFor(root);
    if (!scroller) return null;
    const rect = range.getBoundingClientRect();
    if (rect.height === 0 && rect.top === 0 && rect.bottom === 0) return null; // not rendered
    const view = this.usableView(scroller);
    const viewHeight = view.bottom - view.top;
    if (viewHeight <= 0) return null;
    const margin = (viewHeight * (1 - AUTOSCROLL_BAND)) / 2;
    const bandTop = view.top + margin;
    const bandBottom = view.bottom - margin;
    const desiredTop = view.top + viewHeight * AUTOSCROLL_TARGET;
    const inBand =
      (rect.top >= bandTop && rect.bottom <= bandBottom) ||
      (rect.top <= desiredTop && rect.bottom >= desiredTop);
    const visible = rect.bottom > view.top && rect.top < view.bottom;
    const max = scroller.scrollHeight - scroller.clientHeight;
    const cur = scroller.scrollTop;
    const delta = Math.max(-cur, Math.min(max - cur, rect.top - desiredTop));
    return { scroller, delta, top: cur + delta, inBand, visible };
  }

  private performAutoScroll(scroller: Element, delta: number): void {
    if (Math.abs(delta) < AUTOSCROLL_MIN_DELTA_PX) return; // already there (RT fix 2)
    const viewH = scroller.clientHeight || 1;
    // A big hop jumps instantly; a nearby one glides. Reduced motion is instant.
    const instant = this.reducedMotion() || Math.abs(delta) > viewH;
    const from = scroller.scrollTop;
    this.beginAutoScroll(scroller, from, from + delta, instant);
    // 'instant' (not 'auto') so page CSS scroll-behavior:smooth can't animate our
    // jump past the in-flight flag (RT fix 3).
    scroller.scrollBy?.({ top: delta, behavior: instant ? 'instant' : 'smooth' });
  }

  // Mark our own scroll in flight until scrollend (or a distance-sized timeout,
  // for Chrome 111-113 which lack scrollend) so a user scroll during it is still
  // recognised and we don't start another over it (RT fix 4).
  private beginAutoScroll(scroller: Element, from: number, target: number, instant: boolean): void {
    this.clearAutoScrollInFlight();
    this.autoScrolling = true;
    this.autoScrollFrom = from;
    this.autoScrollTarget = target;
    this.autoScrollStartHeight = scroller.scrollHeight;
    const distance = Math.abs(target - from);
    const onEnd = (): void => this.clearAutoScrollInFlight();
    scroller.addEventListener('scrollend', onEnd, { once: true });
    this.autoScrollEndListener = { scroller, onEnd };
    const ms = instant ? 60 : Math.min(AUTOSCROLL_SCROLLEND_FALLBACK_MS, Math.max(250, distance * 2));
    this.autoScrollEndTimer = window.setTimeout(onEnd, ms);
  }

  // The scroller our in-flight scroll is animating (the one we began on, not
  // whatever is tracked now), or null when nothing is in flight.
  private inFlightScroller(): HTMLElement | null {
    return (this.autoScrollEndListener?.scroller as HTMLElement | null) ?? null;
  }

  // Is the in-flight scroller currently where our own scroll would put it? True
  // while it sits on the path from the start to the expected target (with a few
  // px of slack for sub-pixel rounding and smooth-scroll overshoot). A position
  // off that path means the page or the user moved the view during our flight,
  // so the scroll event is theirs, not ours (1.7.0 review P3).
  private isOwnScrollPosition(): boolean {
    const scroller = this.inFlightScroller();
    if (!scroller) return false;
    const cur = scroller.scrollTop;
    const lo = Math.min(this.autoScrollFrom, this.autoScrollTarget) - AUTOSCROLL_OWN_TOLERANCE_PX;
    const hi = Math.max(this.autoScrollFrom, this.autoScrollTarget) + AUTOSCROLL_OWN_TOLERANCE_PX;
    return cur >= lo && cur <= hi;
  }

  private clearAutoScrollInFlight(): void {
    this.autoScrolling = false;
    if (this.autoScrollEndTimer !== null) {
      clearTimeout(this.autoScrollEndTimer);
      this.autoScrollEndTimer = null;
    }
    if (this.autoScrollEndListener) {
      this.autoScrollEndListener.scroller.removeEventListener('scrollend', this.autoScrollEndListener.onEnd);
      this.autoScrollEndListener = null;
    }
  }

  // Stop an in-flight smooth scroll where it is, so the user takes over cleanly.
  private cancelAutoScroll(): void {
    if (this.autoScrolling && this.currentScroller) {
      (this.currentScroller as HTMLElement).scrollTo?.({ top: this.currentScroller.scrollTop, behavior: 'instant' });
    }
    this.clearAutoScrollInFlight();
  }

  // Run every poll (after the highlight updates): follow the spoken sentence
  // unless held/suspended/blocked/generating, and keep the chip in step.
  private updateAutoScroll(): void {
    const map = this.seekMap;
    const audio = this.audioPlayer;
    if (this.returning || this.replySearch) return; // stepReturn or the reply search owns the page until it is done
    if (this.replyRemoved()) {
      // Still a place to go back to, so keep offering it. Give a quick re-render
      // a moment first, and don't start offering it while paused.
      this.currentScroller = null;
      this.replyGoneAt ||= Date.now();
      if (!audio?.paused && Date.now() - this.replyGoneAt >= REPLY_GONE_MS) this.autoScrollHeld = true;
      return this.setBackToReading(this.autoScrollHeld);
    }
    this.replyGoneAt = 0;
    // Cheapest gates first (RT low: poll cost)
    if (!map || !audio || !loadPrefs().followAlong || !map.root.isConnected || document.hidden) {
      this.currentScroller = null;
      this.autoScrollHeld = false;
      return this.setBackToReading(false);
    }
    const scroller = this.scrollContainerFor(map.root);
    this.currentScroller = scroller; // for the scoped intent listeners
    if (!scroller) return this.setBackToReading(false);

    // Streaming lost the pace (design D state 4), or no sentence is highlighted
    // yet (still acquiring the pace): keep the map and any hold so auto-scroll
    // does not jump the page, but do not follow or chase sentence 0 (design item
    // 4). A user scroll meanwhile arms scrolledBeforeMap (onUserScrollIntent).
    if (this.streamUnsynced || this.highlighted < 0) return;

    const chipShown = this.backToReadingShown();
    // Cheap idle gate: nothing to do while paused/ended and nothing is on hold
    // or suspended (RT low: poll cost). No measuring, no stop-button query.
    if (
      (audio.paused || audio.ended) &&
      !this.autoScrollHeld &&
      !chipShown &&
      Date.now() >= this.autoScrollSuspendedUntil
    ) {
      return;
    }
    const index = this.highlighted;

    const range = this.rangeFor(map, map.sentences[index]);
    const placement = range ? this.sentencePlacement(range, map.root) : null;
    if (!placement) return this.setBackToReading(false);
    this.readingPlace = { scroller, top: placement.top };

    // 0. The user scrolled away before the map existed: start held if the
    //    sentence is off screen, so the map arriving never jumps the page
    if (this.scrolledBeforeMap) {
      this.scrolledBeforeMap = false;
      if (!placement.visible) this.autoScrollHeld = true;
    }

    // 1. Indefinite hold: released only by the band, the chip, or a new clip.
    //    The chip shows only while the sentence is off screen (RT fix 5).
    if (this.autoScrollHeld) {
      if (placement.inBand) this.autoScrollHeld = false;
      else return this.setBackToReading(!placement.visible);
    }

    const suspended = Date.now() < this.autoScrollSuspendedUntil;
    const blocked = audio.paused || audio.ended || this.scrollPointerDown || this.selectionInScroller(scroller);
    // 2. Suspended or blocked: do not follow. A sentence that has gone off screen
    //    becomes an indefinite hold so we never jump it back on our own
    //    (owner 2026-12-07).
    if (suspended || blocked) {
      if (!placement.visible) {
        this.autoScrollHeld = true;
        return this.setBackToReading(true);
      }
      return this.setBackToReading(false); // a nudge that is still visible: no chip, no scroll
    }

    // Steady and in band: nothing to do — and we never query the stop-generating
    // control here, only when we are about to scroll (RT low).
    if (placement.inBand) return this.setBackToReading(false);

    // 3. About to scroll: hold instead if ChatGPT is generating (its own
    //    scroll-to-bottom owns the page). A sentence pushed off screen becomes an
    //    indefinite hold, so generation ending never jumps it back (RT fix 1/6).
    if (this.isChatGptGenerating(scroller)) {
      if (!placement.visible) {
        this.autoScrollHeld = true;
        return this.setBackToReading(true);
      }
      return this.setBackToReading(false);
    }

    this.setBackToReading(false);
    if (this.autoScrolling) return; // our own scroll is animating
    this.performAutoScroll(scroller, placement.delta);
  }

  private backToReadingShown(): boolean {
    const chip = this.playerUI?.querySelector('.back-to-reading') as HTMLElement | null;
    return !!chip && chip.style.display !== 'none';
  }

  // An active text selection in the scroller holds following — but only while it
  // is live: the pointer is down, or the selection changed in the last ~2 s. A
  // selection left on the page long ago must not switch following off forever.
  private selectionInScroller(scroller: Element): boolean {
    if (!this.scrollPointerDown && Date.now() - this.lastSelectionChangeAt > AUTOSCROLL_SELECTION_HOLD_MS) return false;
    const sel = window.getSelection?.();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return false;
    const node = sel.anchorNode;
    return !!node && scroller.contains(node) && !this.inPlayer(node);
  }

  // The user clicked "Back to reading" or pressed its shortcut: release the
  // hold/suspension and bring the reading position back into view, then hide the
  // chip. Never moves focus off the page (focus stays within the player).
  private resumeReading(): void {
    // This is the user's choice: an earlier selection must not re-hold
    this.lastSelectionChangeAt = 0;
    this.autoScrollSuspendedUntil = 0;
    this.autoScrollHeld = false;
    const removed = this.replyRemoved();
    const origin = this.readingPlace?.scroller.scrollTop ?? 0;
    // Nothing highlighted yet (streaming, acquiring): no sentence to bring back
    if (removed || this.aimAtSentence(true)) {
      const { scroller, top } = this.readingPlace!;
      this.scrolledBeforeMap = false; // or a rebuilt map would start on hold
      this.returning = { scroller, origin, place: top, hops: 0, nextAt: 0, foundAt: 0, steadyAt: 0 };
    }
    this.setBackToReading(false);
    if (removed) this.stepReturn();
  }

  // Scroll to the spoken sentence unless it is already in place. Returns whether
  // it is in place, or null when there is no sentence on the page to aim at.
  private aimAtSentence(repaint = false): { inPlace: boolean } | null {
    const map = this.seekMap;
    if (!map || !this.audioPlayer || !map.root.isConnected) return null;
    if (repaint) this.updateSentenceHighlight(true);
    if (this.highlighted < 0) return null;
    const range = this.rangeFor(map, map.sentences[this.highlighted]);
    const placement = range ? this.sentencePlacement(range, map.root) : null;
    if (!placement) return null;
    this.readingPlace = { scroller: placement.scroller, top: placement.top };
    const inPlace = placement.inBand || Math.abs(placement.delta) < AUTOSCROLL_MIN_DELTA_PX;
    if (!inPlace && !this.autoScrolling) this.performAutoScroll(placement.scroller, placement.delta);
    return { inPlace };
  }

  // ChatGPT took the reply being read off the page (it keeps only the messages
  // near the view), but this is still its chat and we know where it was.
  private replyRemoved(): boolean {
    const want = this.seekMapWanted;
    return (
      !!this.audioPlayer &&
      !!want &&
      want.page === location.pathname &&
      !this.seekMap?.root.isConnected &&
      !!this.readingPlace?.scroller.isConnected &&
      !document.hidden &&
      loadPrefs().followAlong
    );
  }

  // Run every poll while returning. With the reply on the page, keep aiming at
  // the sentence until it stays put: ChatGPT restores messages around it, which
  // moves it. With the reply removed, hop to the remembered place, then outwards
  // on either side of it, until ChatGPT puts the reply back.
  private stepReturn(): void {
    const r = this.returning;
    if (!r) return;
    const want = this.seekMapWanted;
    if (!want || want.page !== location.pathname || !r.scroller.isConnected) {
      this.returning = null;
      return;
    }
    const now = Date.now();
    if (findReplyById(want)) {
      r.foundAt ||= now;
      if (this.aimAtSentence()?.inPlace) r.steadyAt ||= now;
      else r.steadyAt = 0; // still moving, or maintainSeekMap is rebuilding
      const steady = r.steadyAt > 0 && now - r.steadyAt >= RETURN_STEADY_MS;
      if (steady || now - r.foundAt >= RETURN_SETTLE_MS) this.returning = null;
      return;
    }
    r.foundAt = 0;
    if (now < r.nextAt) return;
    if (r.hops >= RETURN_MAX_HOPS) {
      // Not found: put the user back where they were, and keep offering
      this.returning = null;
      this.autoScrollHeld = true;
      this.jumpTo(r.scroller, r.origin);
      return;
    }
    const step = Math.ceil(r.hops / 2) * (r.hops % 2 ? -1 : 1); // 0, -1, 1, -2, 2, ...
    this.jumpTo(r.scroller, r.place + step * r.scroller.clientHeight * RETURN_HOP_VIEWS);
    r.hops++;
    r.nextAt = now + RETURN_HOP_MS;
  }

  private jumpTo(scroller: Element, top: number): void {
    const target = Math.max(0, Math.min(scroller.scrollHeight - scroller.clientHeight, top));
    this.beginAutoScroll(scroller, scroller.scrollTop, target, true);
    scroller.scrollBy?.({ top: target - scroller.scrollTop, behavior: 'instant' });
  }

  private setBackToReading(show: boolean): void {
    const chip = this.playerUI?.querySelector('.back-to-reading') as HTMLElement | null;
    if (!chip || !this.playerUI) return;
    const visible = chip.style.display !== 'none';
    if (visible === show) return; // only act on a change
    if (!show && document.activeElement === chip) {
      // Hiding the chip the user is on would drop focus to the page body; keep
      // it in the player instead (never steal focus from ChatGPT).
      (this.playerUI.querySelector('.play-pause-button') as HTMLElement | null)?.focus({ preventScroll: true });
    }
    chip.style.display = show ? 'flex' : 'none';
    // Show it in place of the tip line, so the pill stays one compact row set (RT fix 5)
    this.playerUI.classList.toggle('ra-chip', show);
    if (show) {
      // Unfold so the chip is seen, but only for one tip interval — then let the
      // pill fold as usual (owner 2026-12-07). Hovering/focusing unfolds it and
      // shows the chip again (it stays display:flex; .mini hides it when folded).
      this.expand();
      this.tipHoldUntil = Date.now() + TIP_INTERVAL_MS;
      this.scheduleCollapse();
      this.announce(t('pFollowPaused', 'Following paused')); // live region, once
    } else {
      this.scheduleCollapse();
      this.announcePlaybackStatus(); // restore the normal status
    }
  }

  // Re-announce the player's current playback state into the live region, used
  // when the chip's "Following paused" message is cleared.
  private announcePlaybackStatus(): void {
    if (!this.audioPlayer) return this.announce('');
    this.announce(
      this.audioPlayer.paused ? t('pPaused', 'Audio is paused') : t('pPlaying', 'Audio is playing'),
    );
  }

  // retryShort: the same sentence without its closing "Try Read aloud again",
  // shown instead while the Try again button is offered beside it. Leave it
  // out for an error that pressing Read aloud again would not fix.
  // details: the line "Copy details" copies for this error.
  private handleAudioError(errorMessage: string, retryShort: string | null = null, details = ''): void {
    this.setNotice(null, true); // the error replaces any "Buffering…" or "Still waiting"
    this.currentState.hasError = true;
    this.currentState.errorMessage = errorMessage || t('pPlaybackError', 'Audio playback failed');
    this.errorRetryShort = retryShort;
    this.errorDetails = details;
    this.showCopied(false);
    this.updatePlayerContent();
  }

  private clearError(): void {
    this.currentState.hasError = false;
    this.currentState.errorMessage = '';
    this.errorRetryShort = null;
    this.errorDetails = '';
    this.updatePlayerContent();
  }

  // Copy details: one line about the failure on show, for a report (see
  // detailsLine for what it can hold). The page's own clipboard call, on the
  // user's press, needs no permission of the extension; where the browser
  // refuses it, a selection copy is tried, and if that is refused too,
  // nothing happens.
  private async copyDetails(): Promise<void> {
    const text = this.errorDetails;
    if (!text) return;
    let copied = false;
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch {
      copied = this.copyBySelection(text);
    }
    if (copied && this.errorDetails === text) this.showCopied(true);
  }

  private copyBySelection(text: string): boolean {
    const ui = this.playerUI;
    if (!ui) return false;
    const active = document.activeElement as HTMLElement | null;
    const field = document.createElement('textarea');
    field.value = text;
    field.readOnly = true;
    field.setAttribute('aria-hidden', 'true');
    field.style.cssText = 'position: fixed; top: 0; left: 0; width: 1px; height: 1px; opacity: 0;';
    this.movingFocusIn = true; // our own focus moves, not the user's
    try {
      ui.append(field);
      field.focus({ preventScroll: true });
      field.select();
      return document.execCommand('copy');
    } catch {
      return false;
    } finally {
      field.remove();
      if (active?.isConnected) active.focus({ preventScroll: true });
      this.movingFocusIn = false;
    }
  }

  // "Copied" on the action for a moment (and to a screen reader), then its name again
  private showCopied(copied: boolean): void {
    if (this.copiedTimer !== null) clearTimeout(this.copiedTimer);
    this.copiedTimer = copied ? window.setTimeout(() => this.showCopied(false), COPIED_MS) : null;
    const button = this.playerUI?.querySelector('.copy-details');
    const text = copied ? t('pCopied', 'Copied') : t('pCopyDetails', 'Copy details');
    if (button && button.textContent !== text) button.textContent = text;
    if (copied) this.announce(text);
  }

  private createPlayerUI(): void {
    // A player left by an earlier copy of this script (extension reloaded) or
    // a node squatting on our id: replace it, never adopt it
    document.getElementById('custom-chatgpt-audio-player')?.remove();

    const player = document.createElement('div');
    player.id = 'custom-chatgpt-audio-player';
    player.dataset.raOwned = 'true';
    player.inert = true; // closed until a clip starts
    // The player's text is in the language t() resolves (RT-92), which may
    // differ from ChatGPT's page language. Declare it with that locale's own
    // BCP-47 tag (langTag) — so lang matches the strings actually shown, not
    // the raw UI language — and derive the writing direction from that same tag
    // (not @@bidi_dir, which follows the raw UI language and can disagree), so
    // screen readers, hyphenation and layout treat the player as that language.
    // When the UI language is unsupported, t() falls back to the English
    // strings and langTag falls back to "en" (RT-92 follow-up).
    try {
      const langTag = t('langTag', 'en');
      player.lang = langTag;
      player.dir = isRtlLang(langTag) ? 'rtl' : 'ltr';
    } catch {
      // extension context invalidated: leave lang/dir unset
    }
    const downloadPending = esc(t('pDownloadPending', 'Download will be available once the audio finishes loading'));
    const rewind = esc(t('cmdRewind', 'Rewind 10 seconds'));
    const forward = esc(t('cmdForward', 'Forward 10 seconds'));
    const previousReply = esc(t('pPrevReply', 'Previous reply'));
    const nextReply = esc(t('pNextReply', 'Next reply'));
    const skipLength = esc(t('pSkipLength', 'Skip length in seconds'));
    const progress = esc(t('pProgress', 'Audio progress'));
    const continuousLabel = esc(t('pContinuous', 'Read the next reply when one ends, and new replies as they arrive'));
    // The accessible name starts with the visible label (WCAG 2.5.3)
    const autoplayName = `${esc(t('pAutoplay', 'Autoplay'))}: ${continuousLabel}`;
    const followLabel = esc(
      t('pFollow', 'Follow along: highlight and scroll to the sentence being read, $1+click a sentence to jump to it', [
        isMacPlatform() ? 'Option' : 'Alt',
      ]),
    );
    const backToReading = esc(t('pBackToReading', 'Back to reading'));
    const tryAgain = esc(t('pTryAgain', 'Try again'));
    const shortcutsLabel = esc(t('pShortcuts', 'Shortcuts'));
    // Read now, while the extension context is alive: after an update these
    // can only be shown in the user's language if they were read before it
    // (RT-105; see t()).
    t('pReloadForShortcuts', 'Reload this page to use shortcuts');
    t('pShortcutNone', 'Not set');
    t('pArrowKeys', 'Skip 10 seconds while the player is focused');
    t('pMediaKeys', 'Media keys work too');
    t('pSeekTip', '+ click a sentence to play from there');
    t('cmdPlayPause', 'Play / pause');
    player.innerHTML = `
              <div class="player-container" role="region" aria-label="${esc(t('pRegion', 'Audio player controls'))}">
          <!-- One row. In mini mode (idle) the .collapsible parts fold away,
               leaving play (with a progress ring), the time, Autoplay and close -->
          <div class="player-row">
            <span class="play-ring">
              <svg class="ra-ring" width="44" height="44" viewBox="0 0 44 44" aria-hidden="true">
                <circle class="ring-track" cx="22" cy="22" r="20"/>
                <circle class="ring-fill" cx="22" cy="22" r="20"/>
              </svg>
              <button class="play-pause-button" aria-label="${esc(t('pPlay', 'Play'))}" aria-describedby="chatgpt-ra-playback-status">
                <svg class="play-icon" width="24" height="24" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M8 5v14l11-7z"/>
              </svg>
                <svg class="pause-icon" width="24" height="24" viewBox="0 0 24 24" fill="currentColor" style="display: none;" aria-hidden="true">
                <path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/>
              </svg>
              </button>
            </span>
            <!-- "Back to reading" chip: right after play/pause in the tab order
                 (RT low), on its own line below the row via flex-wrap. Hidden
                 unless auto-scroll is paused with the sentence off screen. -->
            <button class="back-to-reading" type="button" style="display: none;" aria-label="${backToReading}" title="${backToReading}">
              <span class="back-to-reading-pill">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 14 4 9l5-5"/><path d="M4 9h11a5 5 0 0 1 0 10h-3"/></svg>
                <span class="back-to-reading-label">${backToReading}</span>
              </span>
            </button>
            <div class="main-controls collapsible" role="group" aria-label="${esc(t('pControls', 'Playback controls'))}">
              <button class="reply-button reply-previous" type="button" aria-disabled="true" aria-label="${previousReply}" title="${previousReply}"><svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M6 6h2v12H6zM9.5 12 18 6v12z"/></svg></button>
              <button class="skip-button skip-backward" aria-label="${rewind}" title="${rewind}"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 12a7.5 7.5 0 1 0 2.4-5.5"/><path d="M4.5 4v4h4"/><text x="12.2" y="15.3" font-size="6.6" text-anchor="middle" fill="currentColor" stroke="none" font-weight="700">10</text></svg></button>
              <button class="skip-button skip-forward" aria-label="${forward}" title="${forward}"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19.5 12a7.5 7.5 0 1 1-2.4-5.5"/><path d="M19.5 4v4h-4"/><text x="11.8" y="15.3" font-size="6.6" text-anchor="middle" fill="currentColor" stroke="none" font-weight="700">10</text></svg></button>
              <button class="reply-button reply-next" type="button" aria-disabled="true" aria-label="${nextReply}" title="${nextReply}"><svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M16 6h2v12h-2zM6 6l8.5 6L6 18z"/></svg></button>
            </div>
            <section class="progress-container" role="group" aria-label="${progress}">
              <time class="current-time" aria-label="${esc(t('pCurrentTime', 'Current time'))}">0:00</time>
              <span class="time-sep" aria-hidden="true">/</span>
              <div class="progress-bar collapsible" role="slider" aria-label="${progress}" aria-valuemin="0" aria-valuemax="0" aria-valuenow="0" aria-valuetext="0:00" tabindex="0">
              <div class="progress-track">
                <div class="progress-fill"></div>
                <div class="progress-handle"></div>
              </div>
            </div>
              <time class="total-time" aria-label="${esc(t('pDuration', 'Total duration'))}" title="${esc(t('pCalculating', 'Calculating…'))}">${NO_TIME}</time>
              <div id="chatgpt-ra-playback-status" class="sr-only" aria-live="polite"></div>
            </section>
            <div class="speed-selector collapsible" role="group" aria-label="${esc(t('pSpeed', 'Playback speed'))}">
                <button class="speed-button" aria-label="${esc(t('pSpeedCurrent', 'Speed $1. Choose a different speed', ['1x']))}" aria-haspopup="listbox" aria-expanded="false">
                  <span class="speed-text" aria-hidden="true">1x</span>
                  <svg class="dropdown-arrow" width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                    <path d="M7 10l5 5 5-5z"/>
                  </svg>
                </button>
                <div class="speed-dropdown">
                <ul class="speed-list" role="listbox" aria-label="${esc(t('pSpeed', 'Playback speed'))}">
                  ${SPEEDS.map(
                    (speed) => `
                  <li class="speed-option${speed === 1 ? ' selected' : ''}" role="option" data-speed="${speed}" aria-selected="${speed === 1}" tabindex="-1">
                    <span>${speed}x</span>
                    <svg class="check-icon" width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                      <path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/>
                    </svg>
                  </li>`,
                  ).join('')}
                </ul>
                <div class="skip-length">
                  <span class="skip-length-label" aria-hidden="true">${skipLength}</span>
                  <div class="skip-options" role="radiogroup" aria-label="${skipLength}">${SKIP_LENGTHS.map(
                    (seconds) => `<button class="skip-option" type="button" role="radio" aria-checked="false" tabindex="-1" data-skip="${seconds}">${seconds}</button>`,
                  ).join('')}</div>
                </div>
                </div>
              </div>
            <button class="continuous-button" type="button" aria-pressed="false" aria-label="${autoplayName}" title="${continuousLabel}">
              <svg class="continuous-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h10M4 12h10M4 17h6"/><path d="m15.5 14 5 3-5 3z" fill="currentColor"/></svg>
              <span class="continuous-label" aria-hidden="true">${esc(t('pAutoplay', 'Autoplay'))}</span>
            </button>
            <section class="volume-container collapsible" role="group" aria-label="${esc(t('pVolume', 'Volume'))}">
              <button class="volume-button" aria-label="${esc(t('pMute', 'Mute / unmute'))}">
                <svg class="volume-on-icon" width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/>
              </svg>
                <svg class="volume-muted-icon" width="16" height="16" viewBox="0 0 24 24" fill="currentColor" style="display: none;" aria-hidden="true">
                <path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z"/>
              </svg>
              </button>
              <div class="volume-popover">
                <input type="range" class="volume-input" min="0" max="100" value="100" aria-label="${esc(t('pVolume', 'Volume'))}" aria-describedby="chatgpt-ra-volume-description">
              </div>
              <div id="chatgpt-ra-volume-description" class="sr-only">${esc(t('pVolumeHint', 'Use the left and right arrow keys to adjust the volume'))}</div>
            </section>
            <button class="follow-button collapsible" type="button" aria-pressed="true" aria-label="${followLabel}" title="${followLabel}" aria-describedby="chatgpt-ra-follow-status">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6h16M4 11h10M4 16h12"/><path d="M3 20.5h9" stroke-width="3" stroke-opacity="0.55"/></svg>
            </button>
            <span id="chatgpt-ra-follow-status" class="sr-only"></span>
            <button class="download-button pending collapsible" type="button" aria-disabled="true" aria-label="${downloadPending}" title="${downloadPending}">
              <svg class="download-icon" width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <path d="M5 20h14v-2H5v2zM19 9h-4V3H9v6H5l7 7 7-7z"/>
                </svg>
              <span class="download-spinner" aria-hidden="true"></span>
            </button>
            <button class="close-button" aria-label="${esc(t('pClose', 'Close player and stop playback'))}"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg></button>
          </div>
          <div class="error-message" role="alert" style="display: none;" aria-live="assertive">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" style="color: #ef4444;" aria-hidden="true">
              <path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-2h2v2zm0-4h-2V7h2v6z"/>
            </svg>
            <span class="error-text"></span>
            <button class="retry-button" type="button" style="display: none;">${tryAgain}</button>
            <div class="error-more" style="display: none;">
              <button class="copy-details" type="button">${esc(t('pCopyDetails', 'Copy details'))}</button>
            </div>
          </div>
          <div class="loading-indicator" style="display: none;">
            <span class="loading-spinner" role="status" aria-label="${esc(t('pLoading', 'Loading audio'))}"></span>
            <span class="tip"></span>
            <button class="retry-button" type="button" style="display: none;">${tryAgain}</button>
            <button class="shortcuts-button" type="button" aria-expanded="false" aria-controls="chatgpt-ra-shortcuts">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="6" width="19" height="12" rx="2.5"/><path d="M6.5 10h.01M10 10h.01M13.5 10h.01M17 10h.01M8 14h8"/></svg>
              <span>${shortcutsLabel}</span>
            </button>
          </div>
          <div id="chatgpt-ra-shortcuts" class="shortcuts-panel" role="group" aria-label="${shortcutsLabel}" hidden>
            <ul class="shortcuts-list"></ul>
            <p class="shortcuts-note" hidden></p>
            <button class="shortcuts-change" type="button">${esc(t('pChangeShortcuts', 'Change shortcuts'))}</button>
          </div>
          <div class="sr-only">
            ${SHORTCUT_TIPS.map(({ command }) => `<span id="chatgpt-ra-keys-${command}"></span>`).join('')}
          </div>
          <div class="rating-prompt" hidden>
            <span class="rating-text"></span>
            <a class="rating-action" target="_blank" rel="noopener noreferrer"></a>
            <button class="rating-dismiss" type="button"></button>
          </div>
        </div>
        </div>
      </div>
    `;

    // Add CSS styles
    const style = document.createElement('style');
    style.textContent = `
      #custom-chatgpt-audio-player {
        position: fixed;
        top: 20px;
        left: 50%;
        transform: translateX(-50%) translateY(-10px);
        max-width: calc(100vw - 16px); /* fits narrow windows */
        border: 1px solid rgba(255, 255, 255, 0.2);
        border-radius: 16px;
        box-shadow: 0px 0 24px 4px rgba(0, 0, 0, 0.3);
        /* Dark-tinted glass: the page shows through blurred, but the tint keeps
           white text readable on ChatGPT's light theme too (a blur alone left
           white text on white). 0.72 over white ≈ #5f5f5f, ~6:1 contrast. */
        background: rgba(32, 33, 35, 0.72);
        color: white;
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
        z-index: 10000;
        /* Only fade/slide the entry animation — left/top/width change instantly
           so dragging and resizing feel direct, not laggy. */
        transition: opacity 0.3s cubic-bezier(0.4, 0, 0.2, 1),
                    transform 0.3s cubic-bezier(0.4, 0, 0.2, 1);
        backdrop-filter: blur(16px) saturate(160%);
        opacity: 0;
        pointer-events: none;
      }

      #custom-chatgpt-audio-player.visible {
        transform: translateX(-50%) translateY(0);
        opacity: 1;
        pointer-events: auto;
      }

      /* Once the user has dragged/resized, position is explicit (inline left/top/
         width) and the centering transform must be dropped. */
      #custom-chatgpt-audio-player.positioned,
      #custom-chatgpt-audio-player.visible.positioned {
        transform: none;
      }

      /* The player's background is the drag handle (controls aren't) */
      #custom-chatgpt-audio-player .player-container {
        position: relative;
        cursor: grab;
        user-select: none;
        touch-action: none;
      }

      #custom-chatgpt-audio-player.dragging .player-container {
        cursor: grabbing;
      }

      #custom-chatgpt-audio-player .loading-indicator {
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 10px;
        padding: 6px 0 0;
        color: #e2e8f0; /* ~5.17:1 over the glass on a white page */
        font-size: 12px;
      }

      #custom-chatgpt-audio-player .tip {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
        min-height: 22px;
        transition: opacity ${TIP_FADE_MS}ms ease, transform ${TIP_FADE_MS}ms ease;
      }

      #custom-chatgpt-audio-player .tip.tip-out {
        opacity: 0;
        transform: translateY(6px);
      }

      #custom-chatgpt-audio-player .tip.tip-in {
        opacity: 0;
        transform: translateY(6px);
        transition: none;
      }

      @media (prefers-reduced-motion: reduce) {
        #custom-chatgpt-audio-player .tip, #custom-chatgpt-audio-player .tip.tip-out, #custom-chatgpt-audio-player .tip.tip-in{ transform: none; }
      }

      #custom-chatgpt-audio-player .tip .tip-keys {
        display: inline-flex;
        gap: 4px;
      }

      /* Keycaps */
      #custom-chatgpt-audio-player .tip kbd,
      #custom-chatgpt-audio-player .shortcuts-panel kbd {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-width: 24px;
        height: 22px;
        padding: 0 6px;
        box-sizing: border-box;
        border-radius: 6px;
        border: 1px solid rgba(255, 255, 255, 0.22);
        border-bottom-width: 2px;
        background: rgba(255, 255, 255, 0.1);
        color: #f3f4f6;
        font: 600 11px/1 ui-sans-serif, -apple-system, 'Segoe UI', sans-serif;
        letter-spacing: 0.02em;
      }

      #custom-chatgpt-audio-player .loading-spinner {
        width: 16px;
        height: 16px;
        border: 2px solid rgba(255, 255, 255, 0.25);
        border-top-color: #10a37f;
        border-radius: 50%;
        animation: chatgpt-ra-spin 0.8s linear infinite;
        flex-shrink: 0;
      }

      @keyframes chatgpt-ra-spin {
        to { transform: rotate(360deg); }
      }

      #custom-chatgpt-audio-player.disabled {
        pointer-events: none;
      }

      #custom-chatgpt-audio-player.disabled button,
      #custom-chatgpt-audio-player.disabled .progress-track,
      #custom-chatgpt-audio-player.disabled .volume-input,
      #custom-chatgpt-audio-player.disabled .speed-selector {
        opacity: 0.5;
        cursor: not-allowed;
        pointer-events: none;
      }

      #custom-chatgpt-audio-player.disabled .close-button {
        opacity: 1;
        cursor: pointer;
        pointer-events: auto;
      }

      /* Stepping through the replies need not wait for each one to load */
      #custom-chatgpt-audio-player.disabled .reply-button {
        pointer-events: auto;
      }
      #custom-chatgpt-audio-player.disabled .reply-button:not([aria-disabled='true']) {
        opacity: 1;
        cursor: pointer;
      }

      /* Try again: beside a failure sentence, or beside "The audio stopped
         arriving". A failed player is in its disabled state, which turns
         every button off — like Close, this one stays on. */
      #custom-chatgpt-audio-player .retry-button {
        flex: none;
        box-sizing: border-box;
        min-height: 28px;
        padding: 4px 12px;
        border: 1px solid rgba(255, 255, 255, 0.4);
        border-radius: 999px;
        background: rgba(255, 255, 255, 0.14);
        color: #fff;
        font-size: 12px;
        font-weight: 600;
        line-height: 1.3;
        white-space: nowrap;
        cursor: pointer;
        transition: background-color 0.2s;
      }

      #custom-chatgpt-audio-player.disabled .retry-button {
        opacity: 1;
        cursor: pointer;
        pointer-events: auto;
      }

      #custom-chatgpt-audio-player .retry-button:hover {
        background: rgba(255, 255, 255, 0.24);
      }

      /* Pressed: ChatGPT is starting the read-aloud */
      #custom-chatgpt-audio-player .retry-button[aria-disabled='true'] {
        opacity: 0.6;
        cursor: progress;
      }

      #custom-chatgpt-audio-player .error-message .retry-button {
        margin-inline-start: auto;
      }

      /* Copy details: on its own line under the failure, at the end, and
         plainer than Try again: it is for a report, not the next thing to
         do. Like Try again it stays on in the failed (disabled) player. */
      #custom-chatgpt-audio-player .error-more {
        flex: 0 0 100%;
        display: flex;
        justify-content: flex-end;
      }

      #custom-chatgpt-audio-player .copy-details {
        box-sizing: border-box;
        min-height: 28px;
        padding: 4px 8px;
        margin-inline-end: -8px;
        border: 0;
        border-radius: 6px;
        background: none;
        color: inherit;
        font-size: 12px;
        line-height: 1.3;
        text-decoration: underline;
        text-underline-offset: 2px;
        cursor: pointer;
        transition: background-color 0.2s;
      }

      #custom-chatgpt-audio-player.disabled .copy-details {
        opacity: 0.85;
        cursor: pointer;
        pointer-events: auto;
      }

      #custom-chatgpt-audio-player .copy-details:hover {
        background: rgba(255, 255, 255, 0.1);
      }

      /* "Shortcuts": a small entry at the end of the status line, always
         there while the player is unfolded (the tips beside it rotate). It
         opens the list below. Usable while a clip is still loading, too. */
      #custom-chatgpt-audio-player .shortcuts-button {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        flex: none;
        box-sizing: border-box;
        min-height: 24px;
        margin-inline-start: auto;
        padding: 2px 8px;
        border-radius: 6px;
        background: rgba(255, 255, 255, 0.08);
        color: #e2e8f0;
        font-size: 11px;
        font-weight: 600;
        line-height: 1.3;
        white-space: nowrap;
        cursor: pointer;
        transition: background-color 0.2s;
      }

      #custom-chatgpt-audio-player .shortcuts-button:hover,
      #custom-chatgpt-audio-player .shortcuts-button[aria-expanded='true'] {
        background: rgba(255, 255, 255, 0.18);
        color: #fff;
      }

      #custom-chatgpt-audio-player.disabled .shortcuts-button,
      #custom-chatgpt-audio-player.disabled .shortcuts-change {
        opacity: 1;
        cursor: pointer;
        pointer-events: auto;
      }

      /* The list takes the pill's width and wraps inside it (it never makes
         the pill wider), and scrolls if the window is very short */
      #custom-chatgpt-audio-player .shortcuts-panel {
        contain: inline-size;
        box-sizing: border-box;
        max-height: min(60vh, 340px);
        overflow-y: auto;
        overscroll-behavior: contain;
        margin: 2px 4px 6px 8px;
        padding: 8px 6px 4px;
        border-top: 1px solid rgba(255, 255, 255, 0.16);
        color: #e5e5e5;
        font-size: 12px;
        line-height: 1.35;
        white-space: normal;
        cursor: default;
      }

      #custom-chatgpt-audio-player .shortcuts-panel[hidden],
      #custom-chatgpt-audio-player .shortcuts-note[hidden],
      #custom-chatgpt-audio-player .shortcuts-change[hidden] {
        display: none;
      }

      #custom-chatgpt-audio-player .shortcuts-list {
        list-style: none;
        margin: 0;
        padding: 0;
      }

      #custom-chatgpt-audio-player .shortcuts-list li {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        min-height: 28px;
        padding: 2px 0;
      }

      #custom-chatgpt-audio-player .shortcuts-list li.shortcut-lead {
        justify-content: flex-start;
        gap: 8px;
      }

      /* A long name wraps; its keys stay beside it */
      #custom-chatgpt-audio-player .shortcut-name {
        flex: 0 1 auto;
        min-width: 0;
        overflow-wrap: anywhere;
      }

      /* Key names are not mirrored in a right-to-left player */
      #custom-chatgpt-audio-player .shortcut-keys {
        display: inline-flex;
        flex: none;
        gap: 4px;
        direction: ltr;
      }

      #custom-chatgpt-audio-player .shortcut-none {
        flex: none;
        color: #cbd5e1; /* ~4.4:1 over the glass on a white page, and italic: not colour alone */
        font-style: italic;
      }

      #custom-chatgpt-audio-player .shortcuts-note {
        margin: 6px 0 2px;
        color: #e2e8f0;
      }

      #custom-chatgpt-audio-player .shortcuts-change {
        box-sizing: border-box;
        min-height: 28px;
        margin: 6px 0 2px;
        padding: 4px 12px;
        border: 1px solid rgba(255, 255, 255, 0.4);
        border-radius: 999px;
        background: rgba(255, 255, 255, 0.14);
        color: #fff;
        font-size: 12px;
        font-weight: 600;
        line-height: 1.3;
        cursor: pointer;
        transition: background-color 0.2s;
      }

      #custom-chatgpt-audio-player .shortcuts-change:hover {
        background: rgba(255, 255, 255, 0.24);
      }

      /* Fingers need more room than a mouse pointer */
      @media (pointer: coarse) {
        #custom-chatgpt-audio-player .shortcuts-button,
        #custom-chatgpt-audio-player .shortcuts-change,
        #custom-chatgpt-audio-player .retry-button,
        #custom-chatgpt-audio-player .copy-details {
          min-height: 36px;
        }
        #custom-chatgpt-audio-player .shortcuts-list li {
          min-height: 32px;
        }
        #custom-chatgpt-audio-player .skip-option {
          min-height: 36px;
        }
      }

      /* Hoverable while loading so its "available soon" hint shows */
      #custom-chatgpt-audio-player .download-button.pending {
        opacity: 0.6;
        cursor: progress;
        pointer-events: auto;
      }

      #custom-chatgpt-audio-player .skip-button.no-duration,
      #custom-chatgpt-audio-player .speed-selector.no-duration {
        opacity: 0.5;
        cursor: not-allowed;
        pointer-events: none;
      }

      /* Our own button reset: never depend on ChatGPT's page CSS for it */
      #custom-chatgpt-audio-player button {
        background: transparent;
        border: 0;
        margin: 0;
        font-family: inherit;
        line-height: normal;
      }

      /* Focus ring styles for accessibility */
      #custom-chatgpt-audio-player button:focus-visible,
      #custom-chatgpt-audio-player input:focus-visible {
        outline: 2px solid #34d399;
        outline-offset: 2px;
        box-shadow: 0 0 0 4px rgba(16, 163, 127, 0.2);
      }

      /* The speed selector shows a ring when a child is focused, but only for a
         keyboard user: picking a speed with the mouse returns focus to the
         button (:focus-within), which must not leave a green box (owner rule,
         RT-93). .ra-keyboard is set only after keyboard input. */
      #custom-chatgpt-audio-player.ra-keyboard .speed-selector:focus-within {
        outline: 2px solid #34d399;
        outline-offset: 2px;
        box-shadow: 0 0 0 4px rgba(16, 163, 127, 0.2);
      }

      /* The progress slider (a div with role="slider") had no focus style of
         its own (RT-93) */
      #custom-chatgpt-audio-player .progress-bar:focus-visible {
        outline: 2px solid #34d399;
        outline-offset: 4px;
        border-radius: 4px;
      }

      #custom-chatgpt-audio-player .play-pause-button:focus-visible {
        outline: 3px solid #34d399;
        outline-offset: 3px;
        box-shadow: 0 0 0 6px rgba(16, 163, 127, 0.3);
      }

      /* Ensure focus is visible even when disabled */
      #custom-chatgpt-audio-player.disabled button:focus-visible {
        outline: 2px solid rgba(16, 163, 127, 0.7);
        outline-offset: 2px;
        box-shadow: 0 0 0 4px rgba(16, 163, 127, 0.15);
      }

      /* Screen reader only content */
      #custom-chatgpt-audio-player .sr-only {
        position: absolute;
        width: 1px;
        height: 1px;
        padding: 0;
        margin: -1px;
        overflow: hidden;
        clip: rect(0, 0, 0, 0);
        white-space: nowrap;
        border: 0;
      }

      /* Remove default list styling for speed dropdown */
      #custom-chatgpt-audio-player .speed-dropdown {
        list-style: none;
        padding: 0;
        margin: 0;
      }

      /* Fix header and main styling for semantic elements */


      #custom-chatgpt-audio-player .player-container {
        padding: 10px 12px 8px;
      }

      #custom-chatgpt-audio-player .speed-selector {
        position: relative;
        display: inline-block;
      }

      #custom-chatgpt-audio-player .speed-button {
        height: 28px; /* same height as the other header buttons */
        box-sizing: border-box;
        background: rgba(255, 255, 255, 0.1);
        border: 1px solid rgba(255, 255, 255, 0.2);
        color: #fff;
        font-size: 12px;
        cursor: pointer;
        padding: 4px 8px;
        border-radius: 6px;
        transition: all 0.2s;
        font-weight: 500;
        display: flex;
        align-items: center;
        gap: 4px;
      }

      #custom-chatgpt-audio-player .speed-button:hover {
        background: rgba(255, 255, 255, 0.2);
        color: #fff;
      }

      #custom-chatgpt-audio-player .dropdown-arrow {
        transition: transform 0.2s;
      }

      #custom-chatgpt-audio-player .speed-selector:hover .dropdown-arrow,
      #custom-chatgpt-audio-player .speed-selector.open .dropdown-arrow {
        transform: rotate(180deg);
      }

      #custom-chatgpt-audio-player .speed-dropdown {
        position: absolute;
        overflow-y: auto;
        overscroll-behavior: contain;
        top: 100%;
        inset-inline-end: 0;
        margin-top: 4px;
        background: rgba(32, 33, 35, 0.85);
        border: 1px solid rgba(255, 255, 255, 0.2);
        border-radius: 8px;
        box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
        backdrop-filter: blur(16px) saturate(160%);
        min-width: 164px; /* four skip lengths side by side */
        opacity: 0;
        visibility: hidden;
        transform: translateY(-10px);
        transition: all 0.2s cubic-bezier(0.4, 0, 0.2, 1);
        z-index: 1000;
      }

      #custom-chatgpt-audio-player .speed-selector.menu-up .speed-dropdown {
        top: auto;
        bottom: 100%;
        margin-top: 0;
        margin-bottom: 4px;
        transform: translateY(10px);
      }

      #custom-chatgpt-audio-player .speed-selector:hover .speed-dropdown,
      #custom-chatgpt-audio-player .speed-selector.open .speed-dropdown {
        opacity: 1;
        visibility: visible;
        /* Visible at once (only the fade animates), so focus can move in */
        transition: opacity 0.2s cubic-bezier(0.4, 0, 0.2, 1), transform 0.2s cubic-bezier(0.4, 0, 0.2, 1);
        transform: translateY(0);
      }

      #custom-chatgpt-audio-player .speed-option {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 8px 12px;
        cursor: pointer;
        transition: background-color 0.2s;
        font-size: 12px;
        color: #fff;
      }

      #custom-chatgpt-audio-player .speed-option:hover,
      #custom-chatgpt-audio-player .speed-option:focus {
        outline: none;
        background: rgba(255, 255, 255, 0.1);
      }

      #custom-chatgpt-audio-player .speed-option:focus-visible {
        box-shadow: inset 0 0 0 2px #10a37f;
      }

      #custom-chatgpt-audio-player .speed-option.selected {
        background: rgba(255, 255, 255, 0.15);
      }

      #custom-chatgpt-audio-player .speed-option:first-child {
        border-radius: 8px 8px 0 0;
      }

      #custom-chatgpt-audio-player .speed-list {
        list-style: none;
        margin: 0;
        padding: 0;
      }
      /* Stays in view when a short window makes the speeds scroll */
      #custom-chatgpt-audio-player .skip-length {
        position: sticky;
        bottom: 0;
        padding: 8px;
        border-top: 1px solid rgba(255, 255, 255, 0.2);
        background: rgb(32, 33, 35);
        border-radius: 0 0 8px 8px;
      }
      #custom-chatgpt-audio-player .skip-length-label {
        display: block;
        margin-bottom: 6px;
        font-size: 11px;
        color: #c5c5d2;
        white-space: normal;
      }
      #custom-chatgpt-audio-player .skip-options {
        display: flex;
        gap: 4px;
      }
      #custom-chatgpt-audio-player .skip-option {
        flex: 1;
        min-width: 32px;
        min-height: 28px;
        padding: 4px;
        border-radius: 6px;
        background: rgba(255, 255, 255, 0.08);
        color: #fff;
        font-size: 12px;
        cursor: pointer;
      }
      #custom-chatgpt-audio-player .skip-option:hover {
        background: rgba(255, 255, 255, 0.2);
      }
      #custom-chatgpt-audio-player .skip-option[aria-checked='true'] {
        background: #10a37f;
        font-weight: 600;
      }
      #custom-chatgpt-audio-player .reply-button {
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 6px 4px;
        border-radius: 8px;
        color: #fff;
        cursor: pointer;
        transition: background-color 0.2s;
      }
      #custom-chatgpt-audio-player .reply-button:hover {
        background: rgba(255, 255, 255, 0.2);
      }
      #custom-chatgpt-audio-player .reply-button[aria-disabled='true'] {
        opacity: 0.4;
        cursor: default;
        background: transparent;
      }

      #custom-chatgpt-audio-player .check-icon {
        opacity: 0;
        transition: opacity 0.2s;
      }

      #custom-chatgpt-audio-player .speed-option.selected .check-icon {
        opacity: 1;
      }

      #custom-chatgpt-audio-player .close-button {
        background: none;
        border: none;
        color: #e0e0e0;
        font-size: 18px;
        cursor: pointer;
        padding: 4px 6px;
        border-radius: 4px;
        transition: color 0.2s;
      }

      #custom-chatgpt-audio-player .close-button:hover {
        color: #fff;
      }

      #custom-chatgpt-audio-player .rating-prompt {
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 10px;
        margin-top: 12px;
        font-size: 12px;
        color: #e2e8f0; /* ~5.17:1 over the glass on a white page (RT-93) */
      }

      #custom-chatgpt-audio-player .rating-prompt[hidden] {
        display: none;
      }

      #custom-chatgpt-audio-player .rating-prompt .rating-action {
        color: #a7f3d0; /* 5:1 over the glass on a white page */
        font-weight: 600;
        text-decoration: none;
      }

      #custom-chatgpt-audio-player .rating-prompt .rating-action:hover {
        text-decoration: underline;
      }

      #custom-chatgpt-audio-player .rating-prompt .rating-dismiss {
        background: none;
        border: none;
        padding: 0;
        color: #e2e8f0; /* ~5.17:1 over the glass on a white page */
        font-size: 12px;
        text-decoration: underline;
        cursor: pointer;
      }

      #custom-chatgpt-audio-player .rating-prompt .rating-dismiss:hover {
        color: #fff;
      }

      /* Continuous listening: a pill with a switch */
      #custom-chatgpt-audio-player .continuous-button {
        display: flex;
        align-items: center;
        gap: 6px;
        flex: none;
        min-width: 0;
        padding: 4px 6px 4px 10px;
        border: 1px solid rgba(255, 255, 255, 0.25);
        border-radius: 999px;
        background: rgba(255, 255, 255, 0.08);
        color: #fff;
        font-size: 12px;
        font-weight: 500;
        cursor: pointer;
        transition: background-color 0.2s, border-color 0.2s;
      }

      #custom-chatgpt-audio-player .continuous-button:hover {
        background: rgba(255, 255, 255, 0.16);
      }

      /* Long translations shorten with … (the full text is the tooltip) */
      #custom-chatgpt-audio-player .continuous-label {
        min-width: 0;
        overflow: hidden;
        white-space: nowrap;
        text-overflow: ellipsis;
        text-align: start;
      }

      #custom-chatgpt-audio-player .continuous-icon {
        flex: none;
      }

      /* On: filled, so it never reads as disabled on a light page */
      #custom-chatgpt-audio-player .continuous-button[aria-pressed='true'] {
        background: rgba(16, 163, 127, 0.9);
        border-color: #10a37f;
      }

      #custom-chatgpt-audio-player .download-button {
        position: relative;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 28px;
        height: 28px;
        background: none;
        border: none;
        color: #e0e0e0;
        border-radius: 4px;
        transition: color 0.2s;
      }

      #custom-chatgpt-audio-player .download-button:not(.pending):hover {
        color: #fff;
      }

      #custom-chatgpt-audio-player .download-button .download-spinner {
        display: none;
        position: absolute;
        width: 20px;
        height: 20px;
        border: 2px solid rgba(255, 255, 255, 0.2);
        border-top-color: currentColor;
        border-radius: 50%;
        animation: chatgpt-ra-spin 0.8s linear infinite;
      }

      #custom-chatgpt-audio-player .download-button.pending .download-spinner {
        display: block;
      }

      #custom-chatgpt-audio-player .download-button.pending .download-icon {
        transform: scale(0.65);
      }

      #custom-chatgpt-audio-player .skip-button {
        border-radius: 8px;
        padding: 6px 5px;
        display: flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        transition: all 0.2s;
        color: #fff;
        font-size: 12px;
        font-weight: bold;
      }

      #custom-chatgpt-audio-player .skip-button:hover {
        background: rgba(255, 255, 255, 0.2);
        color: #fff;
      }



      #custom-chatgpt-audio-player .play-pause-button {
        background: #10a37f;
        border: none;
        border-radius: 50%;
        width: 38px;
        height: 38px;
        display: flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        transition: all 0.2s;
        flex-shrink: 0;
        color: #fff;
      }

      #custom-chatgpt-audio-player .play-pause-button:hover {
        background: #0d8a6b;
        transform: scale(1.05);
      }

      /* Paused: still round inside its ring, just a touch softer */
      #custom-chatgpt-audio-player .play-pause-button.paused {
        background: rgba(16, 163, 127, 0.85);
      }

      #custom-chatgpt-audio-player .progress-container {
        flex: 1;
        min-width: 0;
        display: flex;
        align-items: center;
        gap: 8px;
      }

      #custom-chatgpt-audio-player .current-time,
      #custom-chatgpt-audio-player .total-time {
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
      }

      #custom-chatgpt-audio-player .progress-bar {
        position: relative;
        height: 6px;
      }

      #custom-chatgpt-audio-player .progress-track {
        width: 100%;
        height: 6px;
        background: rgba(255, 255, 255, 0.18);
        border-radius: 3px;
        position: relative;
        cursor: pointer;
      }

      #custom-chatgpt-audio-player .progress-fill {
        height: 100%;
        background: #34d399; /* ~3.32:1 over the glass on a white page (RT-93) */
        border-radius: 3px;
        width: 0%;
        transition: width 0.1s;
      }

      #custom-chatgpt-audio-player .progress-handle {
        position: absolute;
        top: 50%;
        left: 0%;
        width: 12px;
        height: 12px;
        background: #34d399;
        border-radius: 50%;
        transform: translate(-50%, -50%);
        cursor: pointer;
        opacity: 0;
        transition: opacity 0.2s;
      }

      #custom-chatgpt-audio-player .progress-track:hover .progress-handle {
        opacity: 1;
      }

      #custom-chatgpt-audio-player .volume-container {
        display: flex;
        align-items: center;
        gap: 8px;
        margin-inline: auto;
        width: 50%;
      }

      #custom-chatgpt-audio-player .volume-button {
        background: none;
        border: none;
        color: #e0e0e0;
        cursor: pointer;
        padding: 4px;
        border-radius: 4px;
        transition: all 0.2s;
      }

      #custom-chatgpt-audio-player .volume-button:hover {
        background: rgba(255, 255, 255, 0.12);
        color: #fff;
      }

      #custom-chatgpt-audio-player .volume-input {
        width: 100%;
        height: 4px;
        background: rgba(255, 255, 255, 0.2);
        border-radius: 2px;
        outline: none;
        cursor: pointer;
        -webkit-appearance: none;
        appearance: none;
      }

      #custom-chatgpt-audio-player .volume-input::-webkit-slider-thumb {
        -webkit-appearance: none;
        appearance: none;
        width: 12px;
        height: 12px;
        background: #fff;
        border: 2px solid #10a37f;
        border-radius: 50%;
        cursor: pointer;
      }

      #custom-chatgpt-audio-player .volume-input::-moz-range-thumb {
        width: 12px;
        height: 12px;
        background: #fff;
        border: 2px solid #10a37f;
        border-radius: 50%;
        cursor: pointer;
      }

      #custom-chatgpt-audio-player .error-message {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 2px 8px;
        padding: 12px;
        background: #2d1b1b;
        border: 1px solid #553333;
        border-radius: 8px;
        color: #fca5a5;
        font-size: 14px;
        margin-top: 8px;
      }

      #custom-chatgpt-audio-player .error-message svg {
        flex-shrink: 0;
      }

      /* The sentence takes the room beside the icon and wraps inside it */
      #custom-chatgpt-audio-player .error-text {
        flex: 1 1 0;
        min-width: 0;
      }

      @media (prefers-reduced-motion: reduce) {
        #custom-chatgpt-audio-player,
        #custom-chatgpt-audio-player *:not(.loading-spinner) {
          transition-duration: 0.01ms !important;
        }
      }
    

      /* ===== Orb / pill layout =====
         One row. Idle (.mini): play with a progress ring, the time, Autoplay
         and close. Hover or keyboard focus grows it into the full pill; only
         widths and opacity animate, so it stays smooth. */
      #custom-chatgpt-audio-player {
        width: max-content; /* its content's width, even when centred */
        border-radius: 28px;
        --ra-ease: cubic-bezier(0.22, 1, 0.36, 1);
      }

      #custom-chatgpt-audio-player .player-container {
        padding: 4px 8px 4px 4px;
      }

      #custom-chatgpt-audio-player .player-row {
        display: flex;
        align-items: center;
        white-space: nowrap;
      }

      /* Spacing by margin (not gap), so folded parts leave no holes */
      #custom-chatgpt-audio-player .player-row > * + * {
        margin-inline-start: 6px;
      }

      #custom-chatgpt-audio-player .collapsible {
        max-width: 160px;
        opacity: 1;
        transition: max-width 0.42s var(--ra-ease), opacity 0.28s ease 0.08s, margin 0.42s var(--ra-ease);
      }

      #custom-chatgpt-audio-player.mini .collapsible {
        max-width: 0;
        opacity: 0;
        margin-inline: 0 !important;
        overflow: clip;
        pointer-events: none;
        transition: max-width 0.36s var(--ra-ease), opacity 0.16s ease, margin 0.36s var(--ra-ease);
      }

      /* Play button inside a progress ring */
      #custom-chatgpt-audio-player .play-ring {
        position: relative;
        display: inline-flex;
        width: 44px;
        height: 44px;
        flex: none;
        align-items: center;
        justify-content: center;
      }

      #custom-chatgpt-audio-player .play-ring .ra-ring {
        position: absolute;
        inset: 0;
        transform: rotate(-90deg);
        pointer-events: none;
        transition: opacity 0.25s ease;
      }

      /* Paused: just the button, no ring */
      #custom-chatgpt-audio-player .play-ring:has(.play-pause-button.paused) .ra-ring {
        opacity: 0;
      }

      #custom-chatgpt-audio-player .ring-track,
      #custom-chatgpt-audio-player .ring-fill {
        fill: none;
        stroke-width: 3;
      }

      #custom-chatgpt-audio-player .ring-track {
        stroke: rgba(255, 255, 255, 0.2);
      }

      #custom-chatgpt-audio-player .ring-fill {
        stroke: #34d399; /* ~3.32:1 over the glass on a white page */
        stroke-linecap: round;
        stroke-dasharray: 125.66;
        stroke-dashoffset: 125.66;
        transition: stroke-dashoffset 0.12s linear;
      }

      #custom-chatgpt-audio-player .play-pause-button {
        width: 34px;
        height: 34px;
        border: 0;
        box-shadow: none;
        background: #10a37f;
      }

      #custom-chatgpt-audio-player .play-pause-button svg {
        width: 18px;
        height: 18px;
      }

      #custom-chatgpt-audio-player .main-controls {
        display: flex;
        align-items: center;
        gap: 0;
        /* Transport controls follow the media convention and are never mirrored,
           even when the player is in an RTL locale (RT-92/#7): rewind stays on
           the left, forward on the right, with their ±10 arrows unflipped. */
        direction: ltr;
      }

      #custom-chatgpt-audio-player .skip-button {
        width: 30px;
        height: 30px;
        padding: 0;
        color: #d4d4d4;
      }

      /* Times either side of the bar; "/" between them when folded */
      #custom-chatgpt-audio-player .progress-container {
        display: flex;
        align-items: center;
        flex: none;
        min-width: 0;
        direction: ltr;
      }

      #custom-chatgpt-audio-player .current-time,
      #custom-chatgpt-audio-player .total-time {
        font-size: 11px;
        color: #e5e5e5;
        font-variant-numeric: tabular-nums;
      }

      /* The pill is width:max-content, so a shrinkable bar would collapse to
         its floor even on a wide window. Keep a definite 150px here and narrow
         it through the media queries below instead (RT-63/RT-83). */
      #custom-chatgpt-audio-player .progress-bar {
        flex: none;
        width: 150px;
        max-width: 150px;
        margin-inline: 10px;
      }

      #custom-chatgpt-audio-player .time-sep {
        display: inline-block;
        max-width: 0;
        opacity: 0;
        overflow: clip;
        font-size: 11px;
        color: #e5e5e5; /* was #9b9b9b (~2.4:1); matches the times now (RT-93) */
        transition: max-width 0.36s var(--ra-ease), opacity 0.2s ease, margin 0.36s var(--ra-ease);
      }

      #custom-chatgpt-audio-player.mini .time-sep {
        max-width: 12px;
        opacity: 1;
        margin-inline: 2px;
      }

      #custom-chatgpt-audio-player .speed-button {
        height: 28px;
        border: 0;
        background: transparent;
        padding: 0 6px;
      }

      /* Autoplay: a chip, tinted green when on */
      #custom-chatgpt-audio-player .continuous-button {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        flex: none;
        height: 28px;
        margin-block: 0;
        padding: 0 10px 0 8px;
        border: 0;
        border-radius: 999px;
        background: rgba(255, 255, 255, 0.08);
        color: #d4d4d4;
        font-size: 12px;
        font-weight: 600;
      }

      #custom-chatgpt-audio-player .continuous-button:hover {
        background: rgba(255, 255, 255, 0.14);
      }

      #custom-chatgpt-audio-player .continuous-button[aria-pressed='true'] {
        background: rgba(16, 163, 127, 0.22);
        border: 0;
        color: #b6f5dd;
      }

      /* Volume: a button; the slider pops up above it */
      #custom-chatgpt-audio-player .volume-container {
        position: relative;
        width: auto;
        margin-inline: 0;
        flex: none;
        overflow: visible;
      }

      #custom-chatgpt-audio-player.mini .volume-container {
        overflow: clip;
      }

      #custom-chatgpt-audio-player .volume-popover {
        position: absolute;
        bottom: calc(100% + 10px);
        left: 50%;
        transform: translateX(-50%) translateY(4px);
        padding: 10px 12px;
        border-radius: 12px;
        background: rgba(38, 38, 40, 0.96);
        border: 1px solid rgba(255, 255, 255, 0.12);
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.4);
        opacity: 0;
        visibility: hidden;
        transition: opacity 0.18s ease, transform 0.18s ease, visibility 0s linear 0.18s;
      }

      #custom-chatgpt-audio-player .volume-container:hover .volume-popover,
      #custom-chatgpt-audio-player .volume-container:focus-within .volume-popover {
        opacity: 1;
        visibility: visible;
        transform: translateX(-50%) translateY(0);
        transition: opacity 0.18s ease, transform 0.18s ease;
      }

      #custom-chatgpt-audio-player .volume-popover .volume-input {
        width: 110px;
        display: block;
      }

      #custom-chatgpt-audio-player .download-button,
      #custom-chatgpt-audio-player .close-button,
      #custom-chatgpt-audio-player .volume-button {
        width: 30px;
        height: 30px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        border-radius: 8px;
        color: #d4d4d4;
        flex: none;
      }

      #custom-chatgpt-audio-player .close-button:hover,
      #custom-chatgpt-audio-player .download-button:not(.pending):hover,
      #custom-chatgpt-audio-player .volume-button:hover,
      #custom-chatgpt-audio-player .skip-button:hover {
        background: rgba(255, 255, 255, 0.1);
        color: #fff;
      }

      /* Rows under the pill (tips, errors, the rating prompt) fold too */
      #custom-chatgpt-audio-player .loading-indicator,
      #custom-chatgpt-audio-player .rating-prompt,
      #custom-chatgpt-audio-player .error-message {
        max-height: 120px;
        margin: 8px 8px 6px;
        transition: max-height 0.36s var(--ra-ease), opacity 0.2s ease, padding 0.36s var(--ra-ease);
      }

      /* The status line: spinner and tip at the start, Shortcuts at the end.
         On a narrow pill a long tip wraps and Shortcuts drops below it. */
      #custom-chatgpt-audio-player .loading-indicator {
        justify-content: flex-start;
        flex-wrap: wrap;
        gap: 2px 10px;
        max-height: 120px;
        padding: 2px 8px 6px 12px;
        font-size: 11px;
      }

      #custom-chatgpt-audio-player.mini .loading-indicator,
      #custom-chatgpt-audio-player.mini .rating-prompt {
        max-height: 0;
        opacity: 0;
        padding-block: 0;
        overflow: clip;
      }

      /* An error replaces the row's controls (close stays) */
      #custom-chatgpt-audio-player.has-error .player-row > :not(.close-button) {
        display: none;
      }

      @media (prefers-reduced-motion: reduce) {
        #custom-chatgpt-audio-player .collapsible,
        #custom-chatgpt-audio-player.mini .collapsible,
        #custom-chatgpt-audio-player .time-sep,
        #custom-chatgpt-audio-player .loading-indicator,
        #custom-chatgpt-audio-player .rating-prompt,
        #custom-chatgpt-audio-player .ring-fill {
          transition: none;
        }
      }

      /* Volume slider pops above the button, but near the top of the viewport
         (the default position) there is no room — flip it below (RT-77) */
      #custom-chatgpt-audio-player .volume-container.popover-down .volume-popover {
        top: calc(100% + 10px);
        bottom: auto;
        transform: translateX(-50%) translateY(-4px);
      }

      #custom-chatgpt-audio-player .volume-container.popover-down:hover .volume-popover,
      #custom-chatgpt-audio-player .volume-container.popover-down:focus-within .volume-popover {
        transform: translateX(-50%) translateY(0);
      }

      /* Responsive pill. Under ~720px the Autoplay chip drops to its icon (its
         accessible name stays on the button); under ~600px the progress row
         wraps to a second line so nothing is drawn outside the glass — even
         with a long time ("1:23:45") and speed ("1.25x") the one-row pill is
         ~535px, so Close is off-screen between ~481–548px without the wrap
         (RT-63). */
      @media (max-width: 880px) {
        /* Autoplay keeps its button (and accessible name) but drops to the
           icon; the bar narrows — both shrink the pill's natural width so it
           fits without clipping down to the wrap breakpoint */
        #custom-chatgpt-audio-player .continuous-label {
          display: none;
        }
        #custom-chatgpt-audio-player .continuous-button {
          padding: 0 8px;
        }
        #custom-chatgpt-audio-player .progress-bar {
          width: 90px;
          max-width: 90px;
        }
      }

      @media (max-width: 680px) {
        #custom-chatgpt-audio-player .player-row {
          flex-wrap: wrap;
          justify-content: center;
        }
        /* The progress bar and its times take their own row and fill it */
        #custom-chatgpt-audio-player .progress-container {
          order: 1;
          flex: 1 1 100%;
        }
        #custom-chatgpt-audio-player .progress-bar {
          flex: 1 1 auto;
          width: auto;
          min-width: 60px;
          max-width: none;
        }
        /* A wrapped row must not inherit the horizontal margin as a top gap */
        #custom-chatgpt-audio-player .player-row > .progress-container {
          margin-inline-start: 0;
        }
      }

      /* Phones: closer together, so every button still fits on one line */
      @media (max-width: 420px) {
        #custom-chatgpt-audio-player .player-row > * + * {
          margin-inline-start: 0;
        }
        #custom-chatgpt-audio-player .continuous-button {
          padding: 0 6px;
        }
        #custom-chatgpt-audio-player .speed-button {
          padding: 0 3px;
        }
        #custom-chatgpt-audio-player .reply-button {
          padding: 6px 3px;
        }
      }

      /* A folded (mini) pill is a single row again, whatever the width */
      #custom-chatgpt-audio-player.mini .player-row {
        flex-wrap: nowrap;
      }

      /* The sentence being read, in the reply itself (CSS Custom Highlight
         API: nothing is added to ChatGPT's page) */
      ::highlight(chatgpt-ra-sentence) {
        background-color: rgba(16, 163, 127, 0.28);
      }

      #custom-chatgpt-audio-player .follow-button {
        position: relative;
        width: 30px;
        height: 30px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        border-radius: 8px;
        color: #c4c4c4;
        flex: none;
      }

      #custom-chatgpt-audio-player .follow-button:hover {
        background: rgba(255, 255, 255, 0.1);
      }

      /* Preference ON (RT-93): a tinted fill and an underline bar — a shape cue
         keyed to aria-pressed, so on/off never rests on colour alone. The
         data-state rules below tint it by whether a highlight is actually
         available for this clip (RT-84); aria-pressed still carries the
         preference, so the bar shows in every "on" state. */
      #custom-chatgpt-audio-player .follow-button[aria-pressed='true'] {
        background: rgba(16, 163, 127, 0.22);
        color: #b6f5dd;
      }

      #custom-chatgpt-audio-player .follow-button[aria-pressed='true']::after {
        content: '';
        position: absolute;
        bottom: 4px;
        left: 50%;
        transform: translateX(-50%);
        width: 12px;
        height: 2px;
        border-radius: 1px;
        background: currentColor;
      }

      #custom-chatgpt-audio-player .follow-button[aria-pressed='true']:hover {
        background: rgba(16, 163, 127, 0.3);
      }

      /* Follow-along working state (RT-84): active = on with a highlight;
         loading = waiting for the audio; unavailable = no highlight for this
         reply. The underline above marks "on" for all three. The icon is dimmed
         via its own opacity (never the button's, which would dim the focus ring),
         and unavailable also swaps the solid underline for a dashed one so the
         state carries a non-colour cue. The dim keeps the icon ABOVE the 3:1
         contrast floor on ChatGPT's light theme, measured over the "on" button's
         own green fill rgba(16,163,127,0.22) over the pill — and over its hover
         fill (0.30), the darker backdrop — composited over white: at opacity
         0.85, loading #8ff0cf ≥ 3.32:1 and unavailable #dcdcdc ≥ 3.27:1 over both.
         Active stays at full opacity so the dim still tells the states apart
         (1.8.0 Follow-icon contrast). */
      #custom-chatgpt-audio-player .follow-button[data-state='active'] {
        color: #b6f5dd;
      }
      #custom-chatgpt-audio-player .follow-button[data-state='loading'] {
        color: #8ff0cf;
      }
      #custom-chatgpt-audio-player .follow-button[data-state='loading'] svg,
      #custom-chatgpt-audio-player .follow-button[data-state='unavailable'] svg {
        opacity: 0.85;
      }
      #custom-chatgpt-audio-player .follow-button[data-state='unavailable'] {
        color: #dcdcdc;
      }
      #custom-chatgpt-audio-player .follow-button[data-state='unavailable'][aria-pressed='true']::after {
        height: 0;
        background: none;
        border-bottom: 2px dashed currentColor;
      }

      /* "Back to reading" chip: shown only while auto-scroll is paused with the
         spoken sentence off screen. It sits right after play/pause in the tab
         order, and on its own line below the row (flex-wrap). The button itself
         is a transparent full-width line; the visible chip is the inner pill. It
         lives in the player's own pill — never over ChatGPT. */
      #custom-chatgpt-audio-player.ra-chip:not(.mini) .player-row {
        flex-wrap: wrap;
      }
      #custom-chatgpt-audio-player .back-to-reading {
        order: 1; /* after the row's controls -> onto the wrapped second line */
        flex: 0 0 100%;
        display: none; /* set to flex inline when shown */
        align-items: center;
        justify-content: center;
        margin: 4px 0 2px;
        padding: 0;
        border: none;
        background: none;
        /* The line must not widen the pill (its content would add to the row's
           intrinsic width) nor be a click/drag target outside the visible chip */
        contain: inline-size;
        pointer-events: none;
        outline: none;
      }
      /* Below 600px the progress row is order 1 too: keep the chip under it */
      @media (max-width: 680px) {
        #custom-chatgpt-audio-player .back-to-reading {
          order: 2;
        }
      }
      /* Folded (mini): the chip hides with the rest of the second line; it
         reappears when the pill unfolds on hover/focus (owner 2026-12-07). */
      #custom-chatgpt-audio-player.mini .back-to-reading {
        display: none !important;
      }
      #custom-chatgpt-audio-player .back-to-reading-pill {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        min-height: 24px; /* comfortable tap/click target (RT low) */
        box-sizing: border-box;
        padding: 3px 12px;
        /* Same palette as the Autoplay "on" chip: mint on a soft green tint over
           the dark glass, ≥4.5:1 (RT low). A border adds affordance. */
        border: 1px solid rgba(16, 163, 127, 0.55);
        border-radius: 999px;
        background: rgba(16, 163, 127, 0.22);
        color: #b6f5dd;
        font-size: 12px;
        font-weight: 600;
        line-height: 1.3;
        pointer-events: auto;
        cursor: pointer;
      }
      #custom-chatgpt-audio-player .back-to-reading:hover .back-to-reading-pill {
        background: rgba(16, 163, 127, 0.34);
      }
      /* Keyboard focus ring on the visible chip, not the full-width line */
      #custom-chatgpt-audio-player .back-to-reading:focus-visible {
        outline: none;
      }
      #custom-chatgpt-audio-player .back-to-reading:focus-visible .back-to-reading-pill {
        outline: 2px solid #34d399;
        outline-offset: 2px;
      }
      #custom-chatgpt-audio-player .back-to-reading svg {
        flex: none;
      }
      /* The chip stands in for the tip line, so the pill never grows a row (RT
         fix 5). !important overrides the inline display the loading state sets.
         A status ("Buffering…") still shows: it says why there is no sound. */
      #custom-chatgpt-audio-player.ra-chip:not(.ra-notice):not(.ra-shortcuts) .loading-indicator {
        display: none !important;
      }

      /* Alt/Option held: the sentence a click would play */
      ::highlight(chatgpt-ra-preview) {
        background-color: rgba(16, 163, 127, 0.12);
        text-decoration: underline 2px rgba(16, 163, 127, 0.9);
        text-underline-offset: 3px;
      }

      /* Windows High Contrast / forced-colors: let the OS recolour the glass
         and text; opt out only the parts whose meaning is a fill the OS would
         flatten to one system colour. Placed LAST so these equal-specificity
         rules win over the base on-state colours (e.g. Follow "on") (RT-77). */
      @media (forced-colors: active) {
        #custom-chatgpt-audio-player {
          border: 1px solid CanvasText;
        }
        /* Played vs remaining must stay distinguishable */
        #custom-chatgpt-audio-player .progress-track,
        #custom-chatgpt-audio-player .ring-track {
          forced-color-adjust: none;
          background: GrayText;
          stroke: GrayText;
        }
        #custom-chatgpt-audio-player .progress-fill,
        #custom-chatgpt-audio-player .progress-handle,
        #custom-chatgpt-audio-player .ring-fill {
          forced-color-adjust: none;
          background: Highlight;
          stroke: Highlight;
        }
        /* On-state chips (Autoplay / Follow) and the Back-to-reading chip must
           still read as a filled control the OS would otherwise flatten */
        #custom-chatgpt-audio-player .continuous-button[aria-pressed='true'],
        #custom-chatgpt-audio-player .follow-button[aria-pressed='true'],
        #custom-chatgpt-audio-player .skip-option[aria-checked='true'],
        #custom-chatgpt-audio-player .back-to-reading-pill {
          forced-color-adjust: none;
          background: SelectedItem;
          color: SelectedItemText;
        }
        /* The loading/unavailable icon dimming is a colour cue the OS overrides;
           keep the Follow icon at full opacity here. The selector must match the
           state-scoped dimming rule's specificity (.follow-button[data-state] svg)
           and, placed LAST, win over it (RT-84/#3, C2). */
        #custom-chatgpt-audio-player .follow-button[data-state] svg {
          opacity: 1;
        }
      }
`;

    document.head.appendChild(style);
    document.body.appendChild(player);
    this.playerUI = player;

    this.setupPlayerEventListeners();

    // Initialize volume display
    this.updateVolumeDisplay();

    // Initialize speed selection
    this.setPlaybackSpeed(1.0);
  }

  private updatePlayerContent(): void {
    if (!this.playerUI) return;

    const mainControls = this.playerUI.querySelector('.main-controls') as HTMLElement | null;
    const progressContainer = this.playerUI.querySelector('.progress-container') as HTMLElement | null;
    const volumeContainer = this.playerUI.querySelector('.volume-container') as HTMLElement | null;
    const errorMessage = this.playerUI.querySelector('.error-message') as HTMLElement | null;
    const loadingIndicator = this.playerUI.querySelector('.loading-indicator') as HTMLElement | null;

    // Loading is the window between the request and the audio being playable —
    // shown while the player is still in its disabled state or before duration
    // is known, so the user knows the (OpenAI-dependent) fetch is in progress.
    const isLoading =
      !this.currentState.hasError &&
      (this.playerUI.classList.contains('disabled') || this.currentState.isLoading);

    // Measure focus before the error hides the controls: the play button a
    // keyboard user was on is about to become display:none (RT-85).
    const errorFocusWasInside = this.currentState.hasError && this.playerUI.contains(document.activeElement);
    this.playerUI.classList.toggle('has-error', this.currentState.hasError);
    if (this.currentState.hasError) {
      this.expand(); // an error must be seen
      this.setShortcutsOpen(false); // its entry goes with the status line
      // Show error, hide controls
      if (mainControls) mainControls.style.display = 'none';
      if (progressContainer) progressContainer.style.display = 'none';
      if (volumeContainer) volumeContainer.style.display = 'none';
      if (loadingIndicator) loadingIndicator.style.display = 'none';
      if (errorMessage) {
        errorMessage.style.display = 'flex';
        const errorText = errorMessage.querySelector('.error-text');
        if (errorText && this.errorRetryShort === null && errorText.textContent !== this.currentState.errorMessage) {
          errorText.textContent = this.currentState.errorMessage;
        }
      }
      this.renderRetry(); // the sentence and the button, when Try again applies
      const more = errorMessage?.querySelector('.error-more') as HTMLElement | null;
      if (more) more.style.display = this.errorDetails ? '' : 'none';
      // Focus was on a control that the error just hid: keep it in the player
      // by moving it to what is left — Try again when it is offered (the one
      // thing to do), else Close, so Escape and the close action still work
      // (RT-85). Focus the user has since put on either is left alone.
      const retryButton = errorMessage?.querySelector('.retry-button') as HTMLElement | null;
      const closeButton = this.playerUI.querySelector('.close-button') as HTMLElement | null;
      const active = document.activeElement;
      const onCopy = !!active && !!more?.contains(active);
      if (errorFocusWasInside && active !== retryButton && active !== closeButton && !onCopy) {
        const target = retryButton && retryButton.style.display !== 'none' ? retryButton : closeButton;
        this.movingFocusIn = true;
        target?.focus({ preventScroll: true });
        this.movingFocusIn = false;
      }
    } else {
      // Show controls (the stylesheet sets their layout), hide error
      if (mainControls) mainControls.style.display = '';
      if (progressContainer) progressContainer.style.display = '';
      if (volumeContainer) volumeContainer.style.display = '';
      this.renderRetry(); // before the error row goes: focus on its button moves to play
      if (errorMessage) errorMessage.style.display = 'none';
      if (loadingIndicator) {
        loadingIndicator.style.display = 'flex';
        const spinner = loadingIndicator.querySelector('.loading-spinner') as HTMLElement | null;
        if (spinner) spinner.style.display = isLoading || this.notice ? '' : 'none';
      }
    }
    this.refreshFollowButton();
  }

  private setupPlayerEventListeners(): void {
    if (!this.playerUI) return;

    // Never bind twice (e.g. if init re-runs against an existing player node) —
    // duplicate handlers would double-fire close/play/drag actions
    if (this.playerUI.dataset.listenersBound) return;
    this.playerUI.dataset.listenersBound = 'true';

    // Mini <-> full: grow on pointer or keyboard focus, fold when left alone
    const ui = this.playerUI;
    ui.addEventListener('pointerenter', () => this.expand());
    ui.addEventListener('pointerleave', () => this.scheduleCollapse());
    ui.addEventListener('pointerdown', () => {
      this.pointerDown = true;
      // Clear on pointercancel as well as pointerup: a cancelled gesture (the
      // browser takes over the pointer, a touch is interrupted) fires only
      // pointercancel, and without this the flag would stay stuck true and the
      // pill would never fold again (RT-76).
      const release = (): void => {
        this.pointerDown = false;
        window.removeEventListener('pointerup', release);
        window.removeEventListener('pointercancel', release);
      };
      window.addEventListener('pointerup', release);
      window.addEventListener('pointercancel', release);
    });
    // Track how the user last interacted, to tell a keyboard user (who should
    // keep the pill open, and see focus rings) from a mouse user whose click
    // merely left focus on a control (RT-65). The .ra-keyboard class mirrors it
    // for CSS (e.g. the speed-selector ring). Capture + passive so we never
    // interfere with the page.
    document.addEventListener('pointerdown', () => this.setModality('pointer'), {
      capture: true,
      passive: true,
    });
    document.addEventListener(
      'keydown',
      (e) => {
        const key = (e as KeyboardEvent).key;
        // A lone modifier (e.g. Shift to type a capital) is not navigation
        if (key !== 'Shift' && key !== 'Control' && key !== 'Alt' && key !== 'Meta') {
          this.setModality('keyboard');
        }
      },
      { capture: true, passive: true },
    );

    // A keyboard user arriving on the folded pill (focus lands on play, the one
    // control still visible) grows it back — but our own open-focus must not
    // (RT-65, matching the README's claim).
    ui.addEventListener('focusin', () => {
      if (this.movingFocusIn) return;
      if (this.lastInputModality === 'keyboard') this.expand();
    });
    // A real navigation key with focus inside unfolds and restarts the idle
    // timer, so Tab from the folded play button lands on the first real control
    // (skip-backward). A lone modifier (Alt is our seek-preview key; also
    // Shift/Control/Meta) or a modified chord (Cmd+C, Ctrl+…) must not pop the
    // pill open (RT-65).
    ui.addEventListener('keydown', (e) => {
      const ev = e as KeyboardEvent;
      const key = ev.key;
      if (key === 'Shift' || key === 'Control' || key === 'Alt' || key === 'Meta') return;
      if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
      this.expand();
      this.scheduleCollapse();
    });
    ui.addEventListener('focusout', (e) => {
      if (!ui.contains(e.relatedTarget as Node | null)) this.scheduleCollapse();
    });

    // A dragged pill is re-clamped if the window shrinks, so it never ends up
    // off-screen (RT-83). Only while open, and only writing when it changes.
    window.addEventListener('resize', () => {
      if (this.playerUI?.classList.contains('visible')) this.clampToViewport();
    });
    // The pill's own width changes (fold <-> full over 0.42s, or a responsive
    // breakpoint) also need a re-clamp, measured against the real current
    // width rather than the mid-animation one (RT-83).
    if (typeof ResizeObserver !== 'undefined') {
      new ResizeObserver(() => {
        if (this.playerUI?.classList.contains('visible')) this.clampToViewport();
      }).observe(ui);
    }

    // Close button
    const closeButton = this.playerUI.querySelector('.close-button');
    closeButton?.addEventListener('click', () => {
      this.stopAudio();
    });
    // Escape anywhere in the player closes it (the speed menu takes Escape
    // first when open)
    this.playerUI.addEventListener('keydown', (e) => {
      if ((e as KeyboardEvent).key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      // The Shortcuts list, when open, takes Escape before the player does
      if (this.shortcutsOpen()) {
        this.setShortcutsOpen(false);
        this.movingFocusIn = true;
        (this.playerUI?.querySelector('.shortcuts-button') as HTMLElement | null)?.focus({ preventScroll: true });
        this.movingFocusIn = false;
        return;
      }
      this.stopAudio();
    });

    // Shortcuts: the entry toggles its list; "Change shortcuts" asks the
    // service worker for the browser's settings page
    this.playerUI
      .querySelector('.shortcuts-button')
      ?.addEventListener('click', () => this.setShortcutsOpen(!this.shortcutsOpen()));
    this.playerUI.querySelector('.shortcuts-change')?.addEventListener('click', () => this.openShortcutSettings());
    // Back from another tab (perhaps the shortcut settings): show the keys as
    // they are now
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && this.playerUI?.classList.contains('visible')) this.refreshShortcuts();
    });

    // Simple keys while focus is inside the player: Left and Right skip 10 s
    // back and forward, like the two skip buttons. Left is always back, also
    // in a right-to-left player (the transport is never mirrored). Left to
    // their owners: the progress slider (its own ±5 s arrows and Shift+arrow
    // steps), the volume slider, the speed menu, any text field, and every
    // modified arrow (Alt+Left is the browser's Back). Keys on the page never
    // reach this listener. There is deliberately no player-wide Space: it
    // would fire twice on the focused Play button.
    this.playerUI.addEventListener('keydown', (e) => {
      const ev = e as KeyboardEvent;
      if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
      if (ev.defaultPrevented || ev.shiftKey || ev.ctrlKey || ev.altKey || ev.metaKey || ev.isComposing) return;
      const target = ev.target as HTMLElement | null;
      if (!this.audioPlayer || !target?.closest) return;
      if (target.closest('.progress-bar, .speed-selector, input, textarea, select, [contenteditable]')) return;
      ev.preventDefault();
      if (ev.key === 'ArrowLeft') this.skipBackward();
      else this.skipForward();
      this.currentState.currentTime = this.audioPlayer.currentTime;
      this.updateProgress();
      this.updateTimeDisplay();
    });

    // Try again (in the error, and beside "The audio stopped arriving")
    for (const retryButton of this.playerUI.querySelectorAll('.retry-button')) {
      retryButton.addEventListener('click', () => this.tryAgain());
    }
    this.playerUI.querySelector('.copy-details')?.addEventListener('click', () => void this.copyDetails());

    // Rating prompt (texts set here, not in the markup, so they stay plain text)
    const ratingPrompt = this.playerUI.querySelector('.rating-prompt') as HTMLElement | null;
    if (ratingPrompt) {
      ratingPrompt.querySelector('.rating-text')!.textContent = t('rateTitle', 'Enjoying the player?');
      const ratingAction = ratingPrompt.querySelector('.rating-action') as HTMLAnchorElement;
      ratingAction.textContent = `${t('rateAction', 'Rate it')} ★`;
      ratingAction.href = CHROME_WEB_STORE_REVIEWS_URL;
      ratingAction.addEventListener('click', () => this.finishRatingPrompt());
      const ratingDismiss = ratingPrompt.querySelector('.rating-dismiss') as HTMLButtonElement;
      ratingDismiss.textContent = t('rateDismiss', 'Dismiss');
      ratingDismiss.addEventListener('click', () => this.finishRatingPrompt());
    }

    // Download button
    const downloadButton = this.playerUI.querySelector('.download-button');
    downloadButton?.addEventListener('click', () => {
      this.downloadAudio();
    });

    // Play/pause button
    const playPauseButton = this.playerUI.querySelector('.play-pause-button');
    playPauseButton?.addEventListener('click', () => {
      this.togglePlayPause();
    });

    // Skip backward button
    const skipBackward = this.playerUI.querySelector('.skip-backward');
    skipBackward?.addEventListener('click', () => {
      this.skipBackward();
    });

    // Skip forward button
    const skipForward = this.playerUI.querySelector('.skip-forward');
    skipForward?.addEventListener('click', () => {
      this.skipForward();
    });

    // Previous / Next reply
    this.playerUI.querySelector('.reply-previous')?.addEventListener('click', () => this.goToReply(-1));
    this.playerUI.querySelector('.reply-next')?.addEventListener('click', () => this.goToReply(1));

    // Progress bar
    const progressTrack = this.playerUI.querySelector('.progress-track');
    progressTrack?.addEventListener('click', (e) => {
      this.seekAudio(e as MouseEvent);
    });
    const progressBar = this.playerUI.querySelector('.progress-bar') as HTMLElement | null;
    progressBar?.addEventListener('keydown', (e) => {
      const audio = this.audioPlayer;
      if (!audio) return;
      if (!isFinite(audio.duration) || audio.duration <= 0) {
        // A clip still streaming in has no length yet. Going back needs none:
        // Home starts over (also from the place a resumed clip waits at).
        const back: Record<string, number> = {
          ArrowLeft: audio.currentTime - 5,
          ArrowDown: audio.currentTime - 5,
          PageDown: audio.currentTime - 10,
          Home: 0,
        };
        if (!isStreaming(audio) || e.shiftKey || !(e.key in back)) return;
        e.preventDefault();
        audio.currentTime = Math.max(0, back[e.key]);
        this.currentState.currentTime = audio.currentTime;
        this.updateProgress();
        this.updateTimeDisplay();
        return;
      }
      // Shift+←/→ steps by sentence when a seek map exists, else the ±10 s skip
      // (owner decision B). Plain arrows below stay ±5 s.
      if (e.shiftKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault();
        this.stepOrSkip(e.key === 'ArrowLeft' ? -1 : 1);
        this.currentState.currentTime = audio.currentTime;
        this.updateProgress();
        this.updateTimeDisplay();
        return;
      }
      const targets: Record<string, number> = {
        ArrowLeft: audio.currentTime - 5,
        ArrowDown: audio.currentTime - 5,
        ArrowRight: audio.currentTime + 5,
        ArrowUp: audio.currentTime + 5,
        PageDown: audio.currentTime - 10,
        PageUp: audio.currentTime + 10,
        Home: 0,
        End: audio.duration,
      };
      if (!(e.key in targets)) return;
      e.preventDefault();
      audio.currentTime = Math.max(0, Math.min(audio.duration, targets[e.key]));
      this.currentState.currentTime = audio.currentTime;
      this.updateProgress();
      this.updateTimeDisplay();
    });

    // Volume button (toggle mute)
    const volumeButton = this.playerUI.querySelector('.volume-button');
    volumeButton?.addEventListener('click', () => {
      this.toggleMute();
    });

    // The volume slider pops up above its button. Near the top of the viewport
    // (the player's default position) there is no room, so flip it below
    // before it opens (RT-77).
    const volumeContainer = this.playerUI.querySelector('.volume-container') as HTMLElement | null;
    const volumePopover = this.playerUI.querySelector('.volume-popover') as HTMLElement | null;
    if (volumeContainer && volumePopover) {
      const placeVolume = (): void => {
        const rect = (volumeButton as HTMLElement).getBoundingClientRect();
        const popoverHeight = volumePopover.offsetHeight || 56;
        const down = rect.top - popoverHeight - 12 < 0; // no room above
        volumeContainer.classList.toggle('popover-down', down);
      };
      volumeContainer.addEventListener('pointerenter', placeVolume);
      volumeContainer.addEventListener('focusin', placeVolume);
    }

    // Volume input (native slider)
    const volumeInput = this.playerUI.querySelector('.volume-input') as HTMLInputElement;
    volumeInput?.addEventListener('input', (e) => {
      const volume = parseInt((e.target as HTMLInputElement).value) / 100;
      this.setVolume(volume);
    });

    this.setupSpeedMenu();

    const continuousButton = this.playerUI.querySelector('.continuous-button');
    this.syncContinuousButton();
    continuousButton?.addEventListener('click', () => this.setContinuous(!loadPrefs().continuous));
    this.playerUI
      .querySelector('.follow-button')
      ?.addEventListener('click', () => this.setFollowAlong(!loadPrefs().followAlong));
    this.playerUI.querySelector('.back-to-reading')?.addEventListener('click', () => this.resumeReading());

    // Draggable / resizable window + restore any saved geometry
    this.makePlayerDraggable();
    this.restorePlayerGeometry();
  }

  // Speed menu: opens on hover (mouse) and on click/tap or keyboard. Arrow
  // keys move between speeds, Enter/Space picks, Escape closes. Tab goes on to
  // the skip length under the speeds, and then closes.
  private setupSpeedMenu(): void {
    const selector = this.playerUI?.querySelector('.speed-selector') as HTMLElement | null;
    const button = selector?.querySelector('.speed-button') as HTMLButtonElement | null;
    if (!selector || !button) return;
    const options = (): HTMLElement[] => [...selector.querySelectorAll<HTMLElement>('.speed-option')];

    // Opens upward when the player sits near the bottom of the window, and
    // scrolls if neither side has room for all the speeds
    const dropdown = selector.querySelector('.speed-dropdown') as HTMLElement | null;
    const place = (): void => {
      if (!dropdown) return;
      const rect = button.getBoundingClientRect();
      const below = window.innerHeight - rect.bottom - 12;
      const above = rect.top - 12;
      const up = below < dropdown.scrollHeight && above > below;
      selector.classList.toggle('menu-up', up);
      dropdown.style.maxHeight = `${Math.max(120, up ? above : below)}px`;
    };
    selector.addEventListener('pointerenter', place);
    const setOpen = (open: boolean, focusOption = false): void => {
      if (open) {
        this.expand();
        place();
      }
      selector.classList.toggle('open', open);
      button.setAttribute('aria-expanded', String(open));
      if (open && focusOption) (selector.querySelector<HTMLElement>('.speed-option.selected') ?? options()[0])?.focus();
    };
    const pick = (option: HTMLElement): void => {
      this.setPlaybackSpeed(parseFloat(option.dataset.speed || '1.0'));
      setOpen(false);
      button.focus();
    };

    button.addEventListener('click', (e) => {
      // A keyboard click (detail 0) moves focus into the list
      setOpen(!selector.classList.contains('open'), e.detail === 0);
    });
    button.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation(); // the list's own handler would move one further
        setOpen(true, true);
      }
    });
    for (const option of options()) {
      option.addEventListener('click', () => pick(option));
    }
    selector.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && selector.classList.contains('open')) {
        e.preventDefault();
        e.stopPropagation(); // closes the menu, not the player
        setOpen(false);
        button.focus();
        return;
      }
      const list = options();
      const index = list.indexOf(document.activeElement as HTMLElement);
      if (index < 0) return;
      const moves: Record<string, number> = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: list.length - 1 };
      if (e.key in moves) {
        e.preventDefault();
        list[Math.max(0, Math.min(list.length - 1, moves[e.key]))].focus();
      } else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        pick(list[index]);
      } else if (e.key === 'Tab' && e.shiftKey) {
        setOpen(false);
      } // Tab goes on to the skip length below the speeds
    });

    // Skip length: a radio group. The menu stays open, so the choice is seen.
    const lengths = [...selector.querySelectorAll<HTMLElement>('.skip-option')];
    for (const [index, option] of lengths.entries()) {
      option.addEventListener('click', () => this.setSkipLength(Number(option.dataset.skip)));
      option.addEventListener('keydown', (e) => {
        const rtl = this.playerUI?.dir === 'rtl' ? -1 : 1;
        const moves: Record<string, number> = { ArrowRight: rtl, ArrowLeft: -rtl, ArrowDown: 1, ArrowUp: -1 };
        if (!(e.key in moves)) return;
        e.preventDefault();
        const next = lengths[(index + moves[e.key] + lengths.length) % lengths.length];
        this.setSkipLength(Number(next.dataset.skip));
        next.focus();
      });
    }
    // Close when the pointer or focus goes elsewhere
    document.addEventListener('pointerdown', (e) => {
      if (!selector.contains(e.target as Node)) setOpen(false);
    });
    selector.addEventListener('focusout', (e) => {
      if (!selector.contains(e.relatedTarget as Node | null)) setOpen(false);
    });
  }

  private makePlayerDraggable(): void {
    if (!this.playerUI) return;
    // The whole background is the handle; drags never start on a control
    const header = this.playerUI.querySelector('.player-container') as HTMLElement | null;
    if (!header) return;

    let startX = 0;
    let startY = 0;
    let startLeft = 0;
    let startTop = 0;

    const onMouseMove = (e: MouseEvent): void => {
      if (!this.playerUI) return;
      const left = startLeft + (e.clientX - startX);
      const top = startTop + (e.clientY - startY);
      // Keep the player within the viewport
      const rect = this.playerUI.getBoundingClientRect();
      const maxLeft = window.innerWidth - rect.width;
      const maxTop = window.innerHeight - rect.height;
      const clampedLeft = Math.max(0, Math.min(left, Math.max(0, maxLeft)));
      const clampedTop = Math.max(0, Math.min(top, Math.max(0, maxTop)));
      this.playerUI.style.left = `${clampedLeft}px`;
      this.playerUI.style.top = `${clampedTop}px`;
    };

    const onMouseUp = (): void => {
      document.removeEventListener('pointermove', onMouseMove);
      document.removeEventListener('pointerup', onMouseUp);
      // A cancelled gesture fires only pointercancel, not pointerup: end the
      // drag on it too, or the move listener and the 'dragging' class stay
      // stuck (RT-76 / 1.7.0 P2-3).
      document.removeEventListener('pointercancel', onMouseUp);
      this.playerUI?.classList.remove('dragging');
      // Where they dropped it is the new intended position (RT-83)
      if (this.playerUI) {
        this.intendedPosition = {
          left: parseFloat(this.playerUI.style.left) || 0,
          top: parseFloat(this.playerUI.style.top) || 0,
        };
      }
      this.savePlayerGeometry();
    };

    header.addEventListener('pointerdown', (e) => {
      const mouseEvent = e as MouseEvent;
      // Ignore drags that start on interactive header controls
      const target = mouseEvent.target as HTMLElement;
      if (target.closest('button, .speed-selector, input, a, [role="slider"], .progress-track')) return;
      if (!this.playerUI || this.playerUI.classList.contains('disabled')) return;

      const rect = this.playerUI.getBoundingClientRect();
      // Switch from centering transform to explicit positioning on first drag
      this.playerUI.classList.add('positioned', 'dragging');
      this.playerUI.style.left = `${rect.left}px`;
      this.playerUI.style.top = `${rect.top}px`;
      startX = mouseEvent.clientX;
      startY = mouseEvent.clientY;
      startLeft = rect.left;
      startTop = rect.top;
      mouseEvent.preventDefault();
      document.addEventListener('pointermove', onMouseMove);
      document.addEventListener('pointerup', onMouseUp);
      document.addEventListener('pointercancel', onMouseUp);
    });
  }

  private savePlayerGeometry(): void {
    if (!this.playerUI) return;
    try {
      const geometry: PlayerGeometry = {};
      if (this.playerUI.classList.contains('positioned')) {
        geometry.left = parseFloat(this.playerUI.style.left) || 0;
        geometry.top = parseFloat(this.playerUI.style.top) || 0;
      }
      localStorage.setItem(GEOMETRY_STORAGE_KEY, JSON.stringify(geometry));
    } catch {
      // localStorage may be unavailable (private mode, blocked); position just
      // won't persist, which is a harmless degradation.
    }
  }

  private restorePlayerGeometry(): void {
    if (!this.playerUI) return;
    let geometry: PlayerGeometry | null = null;
    try {
      const raw = localStorage.getItem(GEOMETRY_STORAGE_KEY);
      if (raw) geometry = JSON.parse(raw) as PlayerGeometry;
    } catch {
      geometry = null;
    }
    if (!geometry) return;

    if (Number.isFinite(geometry.left) && Number.isFinite(geometry.top)) {
      this.playerUI.classList.add('positioned');
      this.intendedPosition = { left: geometry.left!, top: geometry.top! };
      this.playerUI.style.left = `${geometry.left}px`;
      this.playerUI.style.top = `${geometry.top}px`;
      // Clamp to the current viewport in case it shrank since last session
      this.clampToViewport();
    }
  }

  // Keep a dragged (explicitly positioned) player inside the viewport. Called
  // on window resize and when the pill changes width (show/unfold), so a pill
  // dragged to the edge of a wide window can't open off-screen after the
  // window shrinks (RT-83). A still-centred player (not .positioned) is left
  // to its transform.
  private clampToViewport(): void {
    const ui = this.playerUI;
    if (!ui || !ui.classList.contains('positioned')) return;
    // While a drag is in progress the live position is the truth; clamping from
    // the (drop-only) intended position would fight the drag and stutter. The
    // drag's own onMouseMove already keeps the pill in the viewport (RT-83).
    if (ui.classList.contains('dragging')) return;
    const rect = ui.getBoundingClientRect();
    const width = rect.width || 440;
    const height = rect.height || 60;
    // Clamp from the intended (dragged) position, not the live one, so a window
    // that grows back moves the pill back toward where the user put it instead
    // of leaving it where a shrink pinned it (RT-83).
    const base = this.intendedPosition ?? {
      left: parseFloat(ui.style.left) || 0,
      top: parseFloat(ui.style.top) || 0,
    };
    const left = Math.max(0, Math.min(base.left, Math.max(0, window.innerWidth - width)));
    const top = Math.max(0, Math.min(base.top, Math.max(0, window.innerHeight - height)));
    // Write only when it actually changes — the pill's own size change fires
    // the ResizeObserver, and rewriting an identical value would be churn.
    if (`${left}px` !== ui.style.left) ui.style.left = `${left}px`;
    if (`${top}px` !== ui.style.top) ui.style.top = `${top}px`;
  }

  private showPlayer(): void {
    if (this.playerUI) {
      this.unfold(); // keeps a pending fold: a playing clip folds when idle
      this.playerUI.inert = false;
      this.playerUI.classList.add('visible');
      this.playerUI.classList.remove('hidden', 'disabled');
      this.startTips();
      this.clampToViewport(); // in case the window shrank while it was closed
      debugLog('[ChatGPT Read Aloud Controller]: Showing player with animation');
      
      // Focus the play button for accessibility
      this.focusPlayButton();
    }
  }

  private showPlayerDisabled(): void {
    if (this.playerUI) {
      this.expand(); // a new clip starts full size, so the controls are seen
      this.playerUI.inert = false;
      this.syncContinuousButton();
      this.playerUI.classList.add('visible', 'disabled');
      this.playerUI.classList.remove('hidden');
      this.startTips();
      debugLog('[ChatGPT Read Aloud Controller]: Showing player disabled with animation');

      // Surface the loading indicator while we wait for the audio
      this.updatePlayerContent();

      // Focus the play button for accessibility (even when disabled)
      this.focusPlayButton();
    }
  }

  // Never take focus from where the user is typing (e.g. the message box)
  // Moves focus to the play button when the user opened the player — never
  // for an auto-advanced clip, never out of a text field, and never late for
  // a clip that has since been replaced (checked when the delay fires)
  private focusPlayButton(): void {
    const token = ++this.focusToken;
    if (this.autoAdvancing) return; // decided now: the flag clears once the clip binds
    // Captured now, while the clip is still the user's own action, not 100 ms
    // later when the pointer/keyboard state may have changed (RT-82).
    const openModality = this.lastInputModality;
    setTimeout(() => {
      if (token !== this.focusToken) return;
      const active = document.activeElement as HTMLElement | null;
      const typing =
        active?.isContentEditable ||
        active?.matches('input, textarea, select, [contenteditable]:not([contenteditable="false"])') ||
        active?.closest('[contenteditable]:not([contenteditable="false"])');
      if (typing) return;
      // Remember where focus was so closing can hand it back (RT-82) — only for
      // a keyboard user (restoring a mouse user's focus would scroll ChatGPT to
      // the reply), only when it was outside the player, and only a live node.
      if (openModality === 'keyboard' && active && !this.playerUI?.contains(active)) {
        this.focusReturnTarget = active;
      }
      // Our own move: must not read as the user keyboard-focusing the pill, and
      // preventScroll since the play button is in a fixed overlay anyway.
      this.movingFocusIn = true;
      (this.playerUI?.querySelector('.play-pause-button') as HTMLElement | null)?.focus({ preventScroll: true });
      this.movingFocusIn = false;
    }, 100); // after the entry animation starts
  }

  // auto: an automatic close (a clip ending), where focus is restored quietly
  // so ChatGPT is never scrolled without the user asking (RT-82)
  private hidePlayer(auto = false): void {
    if (this.playerUI) {
      // A pending open-focus belongs to a player that is now closing; cancel it
      // so it can't refocus play or record a stale return target (RT-82)
      this.focusToken++;
      // Out of the tab order and the accessibility tree while closed
      const focusWasInside = this.playerUI.contains(document.activeElement);
      if (focusWasInside) (document.activeElement as HTMLElement).blur();
      this.playerUI.inert = true;
      this.playerUI.classList.remove('visible');
      this.playerUI.classList.add('hidden');
      this.renderRetry(); // closed: stop watching the page for the Try again offer
      this.setShortcutsOpen(false);
      this.stopTips();
      if (this.collapseTimer !== null) clearTimeout(this.collapseTimer);
      this.collapseTimer = null;
      // Hand keyboard focus back to where it was before the player took it
      // (Escape, Close, or the auto-close after a clip ends) so the next Tab
      // resumes from the reply, not the top of the page (RT-82). A mouse open
      // never set a target, so a pointer close keeps the plain blur above.
      // Scroll into view only when a keyboard user closes it themselves; an
      // automatic close, or a mouse close of a keyboard-opened clip, is quiet.
      if (focusWasInside && this.focusReturnTarget?.isConnected) {
        this.focusReturnTarget.focus({ preventScroll: auto || this.lastInputModality !== 'keyboard' });
      }
      this.focusReturnTarget = null;
      debugLog('[ChatGPT Read Aloud Controller]: Hiding player with animation');
    }
  }

  // Full size, and stay so while the user is on it
  private expand(): void {
    this.updateReplyButtons();
    if (this.collapseTimer !== null) clearTimeout(this.collapseTimer);
    this.collapseTimer = null;
    this.unfold();
  }

  private unfold(): void {
    if (!this.playerUI?.classList.contains('mini')) return;
    this.playerUI.classList.remove('mini');
    this.setFoldedInert(false);
    // The pill grows back over a 0.42s width animation; the ResizeObserver
    // re-clamps against the real width at each step, so we don't clamp here
    // against the still-mini width (RT-83).
  }

  // Record the last input modality and mirror it to a class, so CSS can show a
  // focus ring (e.g. the speed selector's) to keyboard users only (RT-65/RT-93)
  private setModality(modality: 'pointer' | 'keyboard'): void {
    this.lastInputModality = modality;
    this.playerUI?.classList.toggle('ra-keyboard', modality === 'keyboard');
  }

  private scheduleCollapse(): void {
    if (this.collapseTimer !== null) clearTimeout(this.collapseTimer);
    this.collapseTimer = window.setTimeout(() => {
      this.collapseTimer = null;
      this.collapseIfIdle();
    }, COLLAPSE_AFTER_MS);
  }

  // Fold to the mini player — only when nobody is using it and there is
  // nothing to show: not while loading, on an error, or with the menu open
  private collapseIfIdle(): void {
    const ui = this.playerUI;
    if (!ui || !ui.classList.contains('visible') || ui.classList.contains('disabled')) return;
    if (this.currentState.isLoading || this.currentState.hasError || !this.audioPlayer || this.notice) return;
    // Hold the player open while a one-time coach mark is up, so it is seen (RT-72)
    if (Date.now() < this.tipHoldUntil) {
      this.scheduleCollapse();
      return;
    }
    // Never fold while a keyboard user is on a real control — folding would
    // make it (or the next control) inert and unreachable (RT-65). The play
    // button is excluded: it stays visible when folded, and our open-focus
    // leaves it there, so a mouse-opened clip still folds when left alone.
    const active = document.activeElement as HTMLElement | null;
    const keyboardOnControl =
      this.lastInputModality === 'keyboard' &&
      !!active &&
      ui.contains(active) &&
      !active.matches('.play-pause-button');
    if (ui.matches(':hover') || keyboardOnControl || this.pointerDown || ui.querySelector('.speed-selector.open')) return;
    if (this.shortcutsOpen()) return; // the list is being read
    ui.classList.add('mini');
    this.setFoldedInert(true);
  }

  // Folded controls are out of the tab order; focusing what's left (with the
  // keyboard) unfolds the rest
  private setFoldedInert(folded: boolean): void {
    if (!this.playerUI) return;
    const regions = '.collapsible, .rating-prompt, .loading-indicator';
    // A mouse user can leave focus on a control (e.g. Download or Follow) that
    // is about to go inert — and making a focused element inert drops focus to
    // the page body. Return focus to the play button (which stays reachable
    // when folded) first, so folding never costs the user their place (RT-76).
    // Never steal focus from ChatGPT: only move it when it is inside the player.
    if (folded) {
      const active = document.activeElement as HTMLElement | null;
      if (active && this.playerUI.contains(active) && active.closest(regions)) {
        this.movingFocusIn = true; // a self-inflicted focus move must not unfold
        (this.playerUI.querySelector('.play-pause-button') as HTMLElement | null)?.focus({ preventScroll: true });
        this.movingFocusIn = false;
      }
    }
    this.playerUI.querySelectorAll<HTMLElement>(regions).forEach((element) => (element.inert = folded));
  }

  private togglePlayPause(): void {
    if (!this.audioPlayer) return;

    // Read the element, not the polled state: polling is throttled in
    // background tabs, where keyboard shortcuts also arrive
    const playing = !this.audioPlayer.paused;
    debugLog('[ChatGPT Read Aloud Controller]: Toggling play/pause, playing:', playing);

    if (playing) {
      this.audioPlayer.pause();
    } else {
      this.audioPlayer.play().catch((error) => {
        console.error('[ChatGPT Read Aloud Controller]: Error toggling play:', error);
      });
    }
  }

  // auto: the clip ended on its own (not a user Close/Escape); focus is
  // handed back quietly, without scrolling ChatGPT (RT-82)
  // keepQueue: an automatic ending, which never drops a queued new reply (RT-103)
  private stopAudio(auto = false, keepQueue = false): void {
    this.clearSentenceHighlight();
    debugLog('[ChatGPT Read Aloud Controller]: Stopping audio and resetting player');

    // Always tell the interceptor this read-aloud is over, whatever stage it
    // reached. It then aborts a detached download, stops a streaming clip, and
    // removes its hidden element — none of which the player can reach. The clip
    // stays cached for replay, and ChatGPT has already had whatever response or
    // abort it asked for, so this never affects ChatGPT (RT-90).
    const current = this.audioPlayer?.dataset.requestId ?? this.pendingRequestId;
    if (current) {
      window.postMessage(
        { source: MESSAGE_SOURCE, type: 'CANCEL_PLAYBACK', requestId: current },
        window.location.origin,
      );
    }
    // The user closing the player also calls off a Try again. An automatic
    // close does not: pressing ChatGPT's own Stop is a step of Try again, and
    // it closes the player on its way to starting the reply again.
    if (!auto) {
      const look = this.retry?.look;
      if (look?.scroller.isConnected) this.jumpTo(look.scroller, look.origin); // it had scrolled the page
      this.cancelRetry();
    }
    // Closed (or ended, or stopped by ChatGPT's own Stop): nothing to resume.
    // Not while Try again is at work: it keeps the place across its Stop.
    if (!this.retry) this.forgetResumePlace();
    this.autoAdvancing = false;
    // The read-aloud is over: drop any queued new reply and an Autoplay menu
    // click still in progress (a user Close/Escape, or ChatGPT's Stop), cancel
    // a pending auto-start recovery, and release the cross-tab lock.
    if (!keepQueue) {
      this.clearQueue();
      this.startedAfterFailure = false;
    }
    this.cancelMenuClick();
    this.clearAdvanceTimeout();
    // (kept through the Stop that Try again presses: this tab is about to
    // play the reply again, so other tabs go on waiting)
    if (!(auto && this.retry)) this.freeAutoReadLock();
    this.resetPlaybackWatch();
    this.seekMap = null;
    this.seekMapWanted = null;
    this.resetAutoScroll();

    if (this.audioPlayer) {
      this.audioPlayer.pause();
      this.audioPlayer.currentTime = 0;
    }

    // Reset all state to empty
    this.resetPlayerState();

    this.updatePlayPauseButton();
    this.updateTimeDisplay();
    this.hidePlayer(auto);

    this.cleanupAudioResources();
    this.unbindMediaSession(true);
    this.pendingRequestId = null;
  }

  private resetPlayerState(): void {
    debugLog('[ChatGPT Read Aloud Controller]: Resetting player state to empty');
    this.currentState.isPlaying = false;
    this.currentState.currentTime = 0;
    this.currentState.duration = 0;
    this.currentState.volume = 1;
    this.currentState.hasError = false;
    this.currentState.errorMessage = '';
    this.errorRetryShort = null;
    this.errorDetails = '';
    this.currentState.isLoading = false;
    this.currentState.playbackRate = 1.0;
    this.currentState.isMuted = false;
  }

  private resetToInitialState(): void {
    this.endReplySearch();
    this.phraseStarts = []; // they belong to the clip being replaced
    this.pauses = [];
    this.provisionalPhraseStarts = [];
    this.provisionalPauses = [];
    this.lastPartialTo = -1;
    this.resumedToSay = false;
    // Streaming follow-along belongs to the clip being replaced (design I6).
    this.streamAligner = null;
    this.streamText = '';
    this.streamSentences = null;
    this.streamRefused = false;
    this.streamUnsynced = false;
    this.streamMetricsLogged = false;
    this.reconcileHoldIndex = -1;
    this.lastStreamSolveAt = 0;
    this.lastStreamUsablePauses = 0;
    this.lastStreamProbeAt = 0;
    this.warnedNoReply = false;
    this.seekMap = null;
    this.seekMapWanted = null;
    this.lastSeekMapAttempt = 0;
    this.seekMapRetries = 0;
    this.seekMapSettleText = null;
    this.sentenceCache = null;
    this.pausesKnown = false;
    this.loadedAt = 0;
    this.seekMapAnnounced = false;
    this.followButtonState = '';
    this.tipHoldUntil = 0;
    // Clear the coach-mark hold per clip: otherwise, if the player closed within
    // one tip rotation of the coach line (before rotateTip reset it), the next
    // clip would start with holdTip stuck on and freeze its tip area for a
    // rotation or two (stale coach line, 1.8.0 polish).
    this.holdTip = false;
    this.resetPlaybackWatch();
    this.clearSentenceHighlight();
    this.resetAutoScroll();
    debugLog('[ChatGPT Read Aloud Controller]: Resetting to initial state');
    
    // Stop any existing audio
    if (this.audioPlayer) {
      this.audioPlayer.pause();
      this.audioPlayer.currentTime = 0;
    }

    // Release the previous clip's object URL before a new read-aloud replaces
    // it — otherwise every back-to-back playback leaks a full audio blob
    this.cleanupAudioResources();

    // Reset all state
    this.resetPlayerState();

    // Reset UI elements to initial state
    if (this.playerUI) {
      // Ensure player is not in disabled state
      this.playerUI.classList.remove('disabled');

      // Reset time display
      const currentTimeElement = this.playerUI.querySelector('.current-time');
      if (currentTimeElement) currentTimeElement.textContent = '0:00';
      this.showTotalTime(0);

      // Reset progress bar
      const progressFill = this.playerUI.querySelector('.progress-fill') as HTMLElement;
      const progressHandle = this.playerUI.querySelector('.progress-handle') as HTMLElement;
      if (progressFill) progressFill.style.width = '0%';
      if (progressHandle) progressHandle.style.left = '0%';

      // Reset play/pause button to play state
      this.updatePlayPauseButton();

      // Disable duration-dependent controls
      this.disableDurationDependentControls();
    }

    // Clear any references
    this.audioPlayer = null;
    this.pendingRequestId = null;
  }

  private disableDurationDependentControls(): void {
    if (!this.playerUI) return;

    const skipButtons = this.playerUI.querySelectorAll('.skip-button');
    const speedSelector = this.playerUI.querySelector('.speed-selector');

    skipButtons.forEach(button => {
      button.classList.add('no-duration');
    });

    if (speedSelector) {
      speedSelector.classList.add('no-duration');
    }

    debugLog('[ChatGPT Read Aloud Controller]: Disabled duration-dependent controls');
  }

  private enableDurationDependentControls(): void {
    if (!this.playerUI) return;

    const skipButtons = this.playerUI.querySelectorAll('.skip-button');
    const speedSelector = this.playerUI.querySelector('.speed-selector');

    skipButtons.forEach(button => {
      button.classList.remove('no-duration');
    });

    if (speedSelector) {
      speedSelector.classList.remove('no-duration');
    }

    debugLog('[ChatGPT Read Aloud Controller]: Enabled duration-dependent controls');
  }

  private readRatingState(): RatingState {
    try {
      const raw = localStorage.getItem(RATING_STORAGE_KEY);
      const state = raw ? (JSON.parse(raw) as Partial<RatingState>) : {};
      return { plays: Number(state.plays) || 0, done: state.done === true };
    } catch {
      return { plays: 0, done: false };
    }
  }

  private writeRatingState(state: RatingState): void {
    try {
      localStorage.setItem(RATING_STORAGE_KEY, JSON.stringify(state));
    } catch {
      // Storage unavailable: the prompt may show again later, which is harmless
    }
  }

  private recordPlayForRating(): void {
    let storeId: string | undefined;
    try {
      storeId = chrome.runtime?.id;
    } catch {
      return;
    }
    if (storeId !== CHROME_WEB_STORE_ID) return;
    const state = this.readRatingState();
    if (state.done) return;
    state.plays += 1;
    this.writeRatingState(state);
    if (state.plays >= RATING_PROMPT_AFTER_PLAYS) {
      const prompt = this.playerUI?.querySelector('.rating-prompt') as HTMLElement | null;
      if (prompt) prompt.hidden = false;
    }
  }

  // Rated or dismissed: never show the prompt again
  private finishRatingPrompt(): void {
    this.writeRatingState({ ...this.readRatingState(), done: true });
    const prompt = this.playerUI?.querySelector('.rating-prompt') as HTMLElement | null;
    if (prompt) prompt.hidden = true;
  }

  private isDownloadReady(): boolean {
    return !!this.audioPlayer && !!this.currentState.audioUrl?.startsWith('blob:');
  }

  private updateDownloadButton(): void {
    const button = this.playerUI?.querySelector('.download-button') as HTMLButtonElement | null;
    if (!button) return;
    const ready = this.isDownloadReady();
    const hint = ready
      ? t('pDownload', 'Download audio (.aac)')
      : t('pDownloadPending', 'Download will be available once the audio finishes loading');
    // A clip whose download broke off will never have one: not offered at
    // all, instead of a hint that it will become available
    button.style.display = this.cutShortError !== null ? 'none' : '';
    button.classList.toggle('pending', !ready);
    button.setAttribute('aria-disabled', String(!ready));
    button.setAttribute('aria-label', hint);
    button.title = hint;
  }

  private downloadAudio(): void {
    if (!this.isDownloadReady()) return;
    const stamp = new Date().toISOString().slice(0, 16).replace('T', '-').replace(':', '');
    const link = document.createElement('a');
    link.href = this.currentState.audioUrl!;
    link.download = `chatgpt-read-aloud-${stamp}.aac`;
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    link.remove();
  }

  private cleanupAudioResources(): void {
    // Clean up audio URL
    if (this.currentState.audioUrl) {
      URL.revokeObjectURL(this.currentState.audioUrl);
      this.currentState.audioUrl = null;
    }

    // Remove audio element
    if (this.audioPlayer) {
      // A streaming clip's src is a MediaSource object URL, not the download
      // URL freed above; release it too so a normal close doesn't leak it (RT-76)
      const live = this.audioPlayer.src;
      if (live && live.startsWith('blob:')) URL.revokeObjectURL(live);
      this.audioPlayer.src = '';
      this.audioPlayer = null;
      this.unbindMediaSession();
    }

    this.updateDownloadButton();
  }

  private seekAudio(e: MouseEvent): void {
    if (!this.audioPlayer || !this.playerUI) return;

    // Check if duration is valid before seeking
    const duration = this.audioPlayer.duration;
    if (!duration || !isFinite(duration) || duration <= 0) {
      debugLog('[ChatGPT Read Aloud Controller]: Cannot seek - invalid duration:', duration);
      return;
    }

    const progressTrack = this.playerUI.querySelector('.progress-track') as HTMLElement;
    const rect = progressTrack.getBoundingClientRect();
    const clickX = e.clientX - rect.left;
    const percentage = Math.max(0, Math.min(1, clickX / rect.width)); // Clamp between 0 and 1
    const newTime = percentage * duration;

    debugLog(
      '[ChatGPT Read Aloud Controller]: Seeking to:',
      newTime,
      'seconds (',
      Math.round(percentage * 100),
      '%)',
    );
    this.audioPlayer.currentTime = newTime;
  }

  private setVolume(volume: number): void {
    if (!this.audioPlayer) return; // no clip: keyboard on a hidden/disabled slider
    this.currentState.volume = volume;
    if (this.audioPlayer) {
      this.audioPlayer.volume = volume;
    }
    // Moving the slider also unmutes
    if (this.currentState.isMuted && volume > 0) {
      this.currentState.isMuted = false;
      if (this.audioPlayer) this.audioPlayer.muted = false;
      this.updateVolumeDisplay();
    }
    this.rememberPrefs({ volume, muted: this.currentState.isMuted });
  }

  private updateProgress(): void {
    if (!this.playerUI) return;

    // Only update progress if we have valid duration and current time
    const duration = this.currentState.duration;
    const currentTime = this.currentState.currentTime;

    if (!duration || !isFinite(duration) || duration <= 0 || !isFinite(currentTime)) {
      return;
    }

    const percentage = Math.max(0, Math.min(100, (currentTime / duration) * 100));
    const progressFill = this.playerUI.querySelector('.progress-fill') as HTMLElement;
    const progressHandle = this.playerUI.querySelector('.progress-handle') as HTMLElement;

    if (progressFill) {
      progressFill.style.width = `${percentage}%`;
    }
    if (progressHandle) {
      progressHandle.style.left = `${percentage}%`;
    }
    const ring = this.playerUI.querySelector('.ring-fill') as SVGCircleElement | null;
    if (ring) ring.style.strokeDashoffset = String(RING_LENGTH * (1 - percentage / 100));
    const progressBar = this.playerUI.querySelector('.progress-bar');
    if (progressBar) {
      progressBar.setAttribute('aria-valuemax', String(Math.round(duration)));
      progressBar.setAttribute('aria-valuenow', String(Math.round(currentTime)));
      progressBar.setAttribute(
        'aria-valuetext',
        t('pTimeOf', '$1 of $2', [this.formatTime(currentTime), this.formatTime(duration)]),
      );
    }
  }

  private updateTimeDisplay(): void {
    if (!this.playerUI) return;

    const currentTimeElement = this.playerUI.querySelector('.current-time');

    const currentTime = this.currentState.currentTime;
    const duration = this.currentState.duration;

    if (currentTimeElement) {
      const displayTime = isFinite(currentTime) && currentTime >= 0 ? currentTime : 0;
      currentTimeElement.textContent = this.formatTime(displayTime);
    }

    this.showTotalTime(duration);
  }

  // The total time, or a placeholder as wide as one while it is not known: the
  // pill is centred, so a wide word here would slide every button sideways as
  // each clip loads, out from under a pointer pressing Next again and again.
  private showTotalTime(duration: number): void {
    const element = this.playerUI?.querySelector('.total-time');
    if (!element) return;
    const known = isFinite(duration) && duration > 0;
    element.textContent = known ? this.formatTime(duration) : NO_TIME;
    if (known) element.removeAttribute('title');
    else element.setAttribute('title', t('pCalculating', 'Calculating…'));
  }

  private updatePlayPauseButton(): void {
    if (!this.playerUI) return;

    const playIcon = this.playerUI.querySelector('.play-icon') as HTMLElement | null;
    const pauseIcon = this.playerUI.querySelector('.pause-icon') as HTMLElement | null;
    const playPauseButton = this.playerUI.querySelector('.play-pause-button') as HTMLElement | null;
    const playbackStatus = this.playerUI.querySelector('#chatgpt-ra-playback-status') as HTMLElement | null;
    if (!playIcon || !pauseIcon || !playPauseButton) return;

    if (this.currentState.isPlaying) {
      playIcon.style.display = 'none';
      pauseIcon.style.display = 'block';
      playPauseButton.classList.remove('paused');
      playPauseButton.setAttribute('aria-label', t('pPause', 'Pause'));
      
      // Update screen reader status
      if (playbackStatus) {
        playbackStatus.textContent = t('pPlaying', 'Audio is playing');
      }
    } else {
      playIcon.style.display = 'block';
      pauseIcon.style.display = 'none';
      playPauseButton.classList.add('paused');
      playPauseButton.setAttribute('aria-label', t('pPlay', 'Play'));
      
      // Update screen reader status
      if (playbackStatus) {
        playbackStatus.textContent = t('pPaused', 'Audio is paused');
      }
    }
    this.updateShortcutHints(); // the tooltip carries the label that just changed
  }

  private updateVolumeDisplay(): void {
    if (!this.playerUI) return;

    const volumeOnIcon = this.playerUI.querySelector('.volume-on-icon') as HTMLElement | null;
    const volumeMutedIcon = this.playerUI.querySelector('.volume-muted-icon') as HTMLElement | null;
    const volumeInput = this.playerUI.querySelector('.volume-input') as HTMLInputElement | null;
    if (!volumeOnIcon || !volumeMutedIcon) return;

    if (this.currentState.isMuted) {
      volumeOnIcon.style.display = 'none';
      volumeMutedIcon.style.display = 'block';
      if (volumeInput) volumeInput.value = '0';
    } else {
      volumeOnIcon.style.display = 'block';
      volumeMutedIcon.style.display = 'none';
      const volumePercent = this.currentState.volume * 100;
      if (volumeInput) volumeInput.value = volumePercent.toString();
    }
  }

  private setPlaybackSpeed(speed: number, remember = true): void {
    if (!this.audioPlayer || !this.playerUI) return;

    this.currentState.playbackRate = speed;
    this.audioPlayer.playbackRate = speed;

    // Update button text
    const speedText = this.playerUI.querySelector('.speed-text') as HTMLElement;
    if (speedText) {
      speedText.textContent = `${speed}x`;
    }

    // Update dropdown selection and ARIA attributes
    const speedOptions = this.playerUI.querySelectorAll('.speed-option');
    speedOptions.forEach((option) => {
      const optionSpeed = parseFloat(option.getAttribute('data-speed') || '1.0');
      if (optionSpeed === speed) {
        option.classList.add('selected');
        option.setAttribute('aria-selected', 'true');
      } else {
        option.classList.remove('selected');
        option.setAttribute('aria-selected', 'false');
      }
    });

    // Update speed button aria-label
    const speedButton = this.playerUI.querySelector('.speed-button') as HTMLElement;
    if (speedButton) {
      speedButton.setAttribute('aria-label', t('pSpeedCurrent', 'Speed $1. Choose a different speed', [`${speed}x`]));
    }

    if (remember) this.rememberPrefs({ speed });
    debugLog('[ChatGPT Read Aloud Controller]: Playback speed set to:', speed);
  }

  // Saves only the field the user changed, over what is stored: in-memory
  // state can be a reset default (no clip bound) or stale (another tab)
  private rememberPrefs(change: Partial<PlayerPrefs>): void {
    savePrefs({ ...loadPrefs(), ...change });
  }

  // Screen-reader status line (polite)
  private announce(text: string): void {
    const status = this.playerUI?.querySelector('#chatgpt-ra-playback-status');
    if (status) status.textContent = text;
  }

  // The current clip's sentence alignment: the live map, or the cached alignment
  // if the map was dropped (a remount/off-page), so media keys keep stepping by
  // sentence consistently (RT low). sentenceCache is reset per clip.
  private currentSentences(): Sentence[] | null {
    return this.seekMap?.sentences ?? this.sentenceCache?.sentences ?? null;
  }

  // Whether Previous/next should step by sentence (vs the ±10 s skip). While a
  // clip streams, only once the aligner is tracking (at least one interior
  // boundary decided); before that, stepping falls back to ±10 s (design F).
  private canStepBySentence(): boolean {
    const sentences = this.currentSentences();
    if (!sentences || !sentences.length) return false;
    if (this.audioPlayer && isStreaming(this.audioPlayer) && this.streamAligner) {
      // Step by sentence once at least one interior boundary has been analysed
      // (Next can move to it); before that, fall back to ±10 s (design F/item 1).
      return sentences.some((s, i) => i > 0 && s.analysed !== false);
    }
    return true;
  }

  // Previous/next by sentence when an alignment is available, otherwise the
  // existing ±10 s skip (owner decision B). Used by media prev/next and
  // Shift+←/→ on the progress slider.
  private stepOrSkip(direction: -1 | 1): void {
    if (this.canStepBySentence()) this.stepSentence(direction);
    else if (direction < 0) this.skipBackward();
    else this.skipForward();
  }

  // Jump to the previous/next sentence start (the times already carry the phrase
  // lead-in). A second Previous within PREVIOUS_SENTENCE_WINDOW_MS (wall clock)
  // of the last one goes to the sentence before; otherwise Previous restarts the
  // current sentence (RT fix 8). No next sentence (or no alignment): nothing.
  // Streaming (design F / item 1): Next moves to the next ANALYSED sentence
  // (even one the playhead has not reached) — at the analysed frontier it does
  // nothing and says the part has not loaded; Previous uses the frozen
  // (decided) boundaries behind the playhead.
  private stepSentence(direction: -1 | 1): void {
    const sentences = this.currentSentences();
    const audio = this.audioPlayer;
    if (!sentences || !sentences.length || !audio) return;
    const now = audio.currentTime;
    let target: number;
    if (direction > 0) {
      const next = sentences.find((s) => s.time > now + SENTENCE_STEP_EPSILON_S && s.analysed !== false);
      if (!next) {
        // Nothing analysed ahead. If later ones are merely past the streaming
        // frontier, say so; otherwise we are in the last sentence.
        if (this.streamAligner && isStreaming(audio) && sentences.some((s) => s.analysed === false)) {
          this.announceNoSeek();
        }
        return;
      }
      if (!Number.isFinite(next.time)) return;
      target = next.time;
    } else {
      let current = 0;
      sentences.forEach((sentence, i) => {
        if (sentence.time <= now + 0.05 && sentence.decided !== false) current = i;
      });
      const wall = Date.now();
      const doublePress = wall - this.lastPreviousPressAt <= PREVIOUS_SENTENCE_WINDOW_MS;
      this.lastPreviousPressAt = wall;
      target = sentences[doublePress && current > 0 ? current - 1 : current].time;
    }
    // Clamp to inside the analysed/buffered audio while streaming, like Alt+click (I3).
    target = this.clampSeekToBuffered(audio, target);
    if (!Number.isFinite(target)) return;
    audio.currentTime = Math.max(0, target);
    this.currentState.currentTime = audio.currentTime;
    this.updateProgress();
    this.updateTimeDisplay();
    this.reflectStream(); // lock through the target so the highlight lands on it
    this.updateSentenceHighlight(true);
    debugLog('[ChatGPT Read Aloud Controller]: Stepped to sentence start at:', target);
  }

  // How far from the target a skip may land to start on a phrase. A short skip
  // gets less, so 5 seconds never turns into 2 or 8.
  private snapWindow(seconds: number): number {
    return Math.min(SNAP_WINDOW_S, seconds * 0.3);
  }

  private skipBackward(): void {
    if (!this.audioPlayer) return;
    const length = loadPrefs().skip;

    const now = this.audioPlayer.currentTime;
    // No phrase snapping on an approximate timeline: the move is exact.
    // Before the final PAUSES, snap to the provisional pauses from streaming.
    const starts = this.approximate() ? [] : this.pausesKnown ? this.phraseStarts : this.provisionalPhraseStarts;
    const newTime = Math.max(0, snapToPhrase(starts, now - length, (t) => t < now - 2, this.snapWindow(length)));
    this.audioPlayer.currentTime = newTime;
    debugLog('[ChatGPT Read Aloud Controller]: Skipped backward to:', newTime);
  }

  private skipForward(): void {
    if (!this.audioPlayer) return;
    const length = loadPrefs().skip;

    const audio = this.audioPlayer;
    const now = audio.currentTime;
    let maxTime = audio.duration || this.currentState.duration;
    if (!maxTime || !isFinite(maxTime)) {
      // A clip still streaming in has no final duration (it reads Infinity until
      // endOfStream). Skip within what has already buffered instead of refusing:
      // the end of the last buffered range, less a small margin so the seek
      // stays safely inside it. Only when that is actually ahead (P2-2).
      const buffered = audio.buffered;
      const end = buffered && buffered.length ? buffered.end(buffered.length - 1) : 0;
      maxTime = end - 0.25;
      if (!(maxTime > now + 1)) return; // nothing useful buffered ahead yet
    }
    // No phrase snapping on an approximate timeline: the move is exact.
    // Before the final PAUSES, snap to the provisional pauses from streaming.
    const starts = this.approximate() ? [] : this.pausesKnown ? this.phraseStarts : this.provisionalPhraseStarts;
    const newTime = Math.min(maxTime, snapToPhrase(starts, now + length, (t) => t > now + 2, this.snapWindow(length)));
    audio.currentTime = newTime;
    debugLog('[ChatGPT Read Aloud Controller]: Skipped forward to:', newTime);
  }

  private toggleMute(): void {
    if (!this.audioPlayer || !this.playerUI) return;

    this.currentState.isMuted = !this.currentState.isMuted;
    this.audioPlayer.muted = this.currentState.isMuted;
    this.updateVolumeDisplay();
    this.rememberPrefs({ muted: this.currentState.isMuted });
    debugLog('[ChatGPT Read Aloud Controller]: Toggled mute to:', this.currentState.isMuted);
  }

  private formatTime(seconds: number): string {
    const minutes = Math.floor(seconds / 60);
    const remainingSeconds = Math.floor(seconds % 60);
    return `${minutes}:${remainingSeconds.toString().padStart(2, '0')}`;
  }
}

// Global controller instance to prevent duplicates
let controllerInstance: ChatGPTReadAloudController | null = null;

// Initialize the controller when the page loads
function initializeChatGPTReadAloudController(): void {
  // Check if we're on ChatGPT
  if (window.location.hostname === 'chatgpt.com') {
    // Only create one instance
    if (!controllerInstance) {
      debugLog('[ChatGPT Read Aloud Controller]: Initializing on ChatGPT');
      debugLog('[ChatGPT Read Aloud Controller]: Document ready state:', document.readyState);
      controllerInstance = new ChatGPTReadAloudController();
    } else {
      debugLog('[ChatGPT Read Aloud Controller]: Controller already exists, skipping initialization');
    }
  } else {
    debugLog(
      '[ChatGPT Read Aloud Controller]: Not on ChatGPT domain, current hostname:',
      window.location.hostname,
    );
  }
}

// Initialize based on document ready state
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initializeChatGPTReadAloudController);
} else {
  initializeChatGPTReadAloudController();
}

