// The two scripts share no module (src/interceptor.ts runs in the page's
// world, src/index.ts in the extension's), so everything they agree on is
// written twice: the message types and their fields, the keys on the audio
// element's dataset, and a few names. These tests read both sources and fail
// when one side changes and the other does not (RT-107).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (path) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8');
const interceptor = read('interceptor.ts');
const player = read('index.ts');
const sorted = (values) => [...new Set(values)].sort();
const all = (source, pattern, group = 1) => sorted([...source.matchAll(pattern)].map((match) => match[group]));
const constant = (source, name) => source.match(new RegExp(`const ${name} = ([^;]+);`))?.[1].trim();

// The text of a block that starts at `from` and ends at the brace or bracket
// matching the first one after it
function block(source, from) {
  const start = source.indexOf(from);
  assert.notEqual(start, -1, `not found: ${from}`);
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let at = open; at < source.length; at++) {
    if (source[at] === '{') depth++;
    if (source[at] === '}' && --depth === 0) return source.slice(open, at + 1);
  }
  assert.fail(`unbalanced block: ${from}`);
}

test('contract: the names both scripts use are the same on each side', () => {
  for (const name of ['AUDIO_ELEMENT_ID', 'MESSAGE_SOURCE', 'MEDIA_TITLE', 'MENU_CLICK_WINDOW_MS']) {
    assert.ok(constant(interceptor, name), `${name} in the interceptor`);
    assert.equal(constant(player, name), constant(interceptor, name), name);
  }
  // The attributes a reply's message id is read from, in the same order
  const list = (text) => text.replace(/\s+as const$/, '');
  assert.equal(list(constant(player, 'MESSAGE_ID_ATTRS')), constant(interceptor, 'MESSAGE_ID_ATTRIBUTES'));
  // The player's own element, which the interceptor leaves out of "page clicks"
  const playerId = constant(interceptor, 'PLAYER_ID').replace(/'/g, '');
  assert.ok(player.includes(`player.id = '${playerId}';`), 'the id the player gives its element');
  // The debug switch
  const debugKey = /getItem\('(chatgpt-read-aloud-controls:debug)'\)/;
  assert.equal(player.match(debugKey)?.[1], interceptor.match(debugKey)?.[1]);
  assert.ok(player.match(debugKey));
});

test('contract: every message type the interceptor posts is handled by the player, and only those', () => {
  const posted = all(interceptor, /postToContentScript\(\s*'([A-Z_]+)'/g);
  const signature = interceptor.slice(interceptor.indexOf('function postToContentScript('), interceptor.indexOf('): void', interceptor.indexOf('function postToContentScript(')));
  const declared = all(signature, /\| '([A-Z_]+)'/g);
  const handled = all(block(player, 'private setupMessageListener()'), /case '([A-Z_]+)':/g);
  const typed = all(block(player, 'interface SynthesizeMessage'), /\| '([A-Z_]+)'/g);
  assert.ok(posted.length >= 7, `found only ${posted.length} message types`);
  assert.deepEqual(declared, posted, 'the interceptor posts every type it declares');
  assert.deepEqual(handled, posted, 'the player handles exactly what is posted');
  assert.deepEqual(typed, posted, "the player's message type lists them all");

  // The other direction: from the player to the interceptor
  const fromPlayer = all(player, /type: '([A-Z_]+)', requestId/g);
  const listened = all(interceptor, /event\.data\.type [!=]== '([A-Z_]+)'/g);
  assert.deepEqual(fromPlayer, ['CANCEL_PLAYBACK', 'RESUME_PLACE']);
  assert.deepEqual(listened, fromPlayer);
  assert.match(interceptor, /const \{ requestId \} = event\.data;/, 'and it reads the request id the player sends');
  // The place to resume at: the request it belongs to, and the seconds (left
  // out to forget it)
  assert.match(player, /type: 'RESUME_PLACE', requestId, time \}/, 'a place is sent with its time');
  assert.match(player, /type: 'RESUME_PLACE', requestId \}/, 'and taken back without one');
  assert.match(interceptor, /const \{ requestId: failedId, time \} = event\.data;/, 'the interceptor reads both');
});

test('contract: the fields the player reads from a message are the fields the interceptor sends', () => {
  // What the interceptor puts in its messages: the keys of each call's extra
  // object. A failure's are built in one place, from `extra` less what is
  // kept for the console line.
  const sent = new Set();
  for (const [, extra] of interceptor.matchAll(/postToContentScript\(\s*'[A-Z_]+',\s*requestId,\s*\{([^}]*)\}/g)) {
    // (a key opens the object or follows a comma; what follows a colon is a value)
    for (const [, key] of extra.matchAll(/(?:^|,|\.\.\.)\s*(\w+)\s*(?=[:,]|$)/g)) sent.add(key);
  }
  assert.ok(sent.delete('forPlayer'), 'a failure spreads `forPlayer` into its message');
  const failure = interceptor.match(/extra: \{([^}]+)\},\s*\): void => \{\s*const \{ ([\w, ]+), \.\.\.forPlayer \} = extra;/);
  assert.ok(failure, 'the failure fields are where expected');
  const kept = failure[2].split(',').map((name) => name.trim());
  for (const [, key] of failure[1].matchAll(/(\w+)\??:/g)) if (!kept.includes(key)) sent.add(key);

  const read = all(block(player, 'private setupMessageListener()'), /\bmessage\.(\w+)/g).filter(
    (field) => !['type', 'requestId'].includes(field),
  );
  const declared = all(block(player, 'interface SynthesizeMessage'), /^\s*(\w+)\??:/gm).filter(
    (field) => !['source', 'type', 'requestId'].includes(field),
  );
  assert.ok(read.length >= 8, `found only ${read.length} fields`);
  assert.deepEqual(
    read.filter((field) => !sent.has(field)),
    [],
    'the player reads a field the interceptor never sends',
  );
  assert.deepEqual(sorted(declared), sorted(sent), "the player's message type lists exactly the fields sent");
  // Sent for the record only; the player decides by the fixed `reason` code
  // and never shows text from a message (RT-100)
  assert.deepEqual(sorted(sent).filter((field) => !read.includes(field)), ['statusCode']);
});

test('contract: the audio element carries the same dataset keys on both sides', () => {
  const written = all(interceptor, /\baudio\.dataset\.(\w+) = /g);
  const readByPlayer = all(player, /\b(?:audio|audioPlayer\??|boundAudio)\.dataset\.(\w+)/g);
  assert.deepEqual(written, ['approximate', 'arrived', 'downloadUrl', 'requestId', 'resumed', 'streaming']);
  assert.deepEqual(readByPlayer, written, 'the player reads exactly the keys the interceptor writes');
  // ...and the values it compares against are the ones written
  for (const key of ['streaming', 'approximate', 'resumed']) {
    assert.ok(interceptor.includes(`audio.dataset.${key} = 'true';`), `${key} is written as 'true'`);
    assert.match(player, new RegExp(`dataset\\.${key} === 'true'`), `${key} is compared with 'true'`);
  }
});
