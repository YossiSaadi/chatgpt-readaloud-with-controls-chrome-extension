import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const root = new URL('../', import.meta.url);
const code = ts.transpileModule(readFileSync(new URL('src/background.ts', root), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;

// Loads the worker with fake tabs. `reply(tab)` decides each tab's answer:
// true (handled), anything else (no clip), or a thrown error (no content script).
function loadWorker(tabs, reply) {
  const queries = [];
  const sent = [];
  let onCommand;
  let onMessage;
  const chrome = {
    runtime: { id: 'our-extension', onMessage: { addListener: (listener) => (onMessage = listener) } },
    commands: {
      onCommand: { addListener: (listener) => (onCommand = listener) },
      getAll: async () => [
        { name: 'rewind', shortcut: '⌃⇧J' },
        { name: 'play-pause', shortcut: '' }, // unassigned
        { name: '_execute_action', shortcut: '' },
      ],
    },
    tabs: {
      query: async (filter) => {
        queries.push(JSON.parse(JSON.stringify(filter))); // out of the sandbox realm
        return tabs.map((tab) => ({ ...tab }));
      },
      sendMessage: async (tabId, message, options) => {
        sent.push(JSON.parse(JSON.stringify({ tabId, message, options })));
        return reply(tabs.find((tab) => tab.id === tabId));
      },
    },
  };
  vm.runInNewContext(code, { chrome, exports: {}, setTimeout });
  const press = async (command) => {
    onCommand(command);
    for (let i = 0; i < 10; i++) await setImmediate();
  };
  // Returns the reply, or 'no reply' if the listener declined the message
  const ask = (message, senderId = 'our-extension') =>
    new Promise((resolve) => {
      const async = onMessage(message, { id: senderId }, (value) => resolve(JSON.parse(JSON.stringify(value))));
      if (async !== true) resolve('no reply');
    });
  return { press, queries, sent, ask };
}

test('asks only chatgpt.com tabs, to the top frame', async () => {
  const worker = loadWorker([{ id: 1 }], () => true);
  await worker.press('rewind');
  assert.deepEqual(worker.queries, [{ url: 'https://chatgpt.com/*' }]);
  const [{ message, ...rest }] = worker.sent;
  assert.deepEqual(rest, { tabId: 1, options: { frameId: 0 } });
  assert.equal(message.command, 'rewind');
  // A deadline, so a tab that answers late doesn't act after we moved on
  assert.equal(typeof message.deadline, 'number');
});

test('tries the playing tab first, then the most recently used', async () => {
  const worker = loadWorker(
    [
      { id: 1, audible: false, lastAccessed: 300 },
      { id: 2, audible: true, lastAccessed: 100 },
      { id: 3, audible: false, lastAccessed: 200 },
    ],
    () => undefined, // nobody has a clip, so every tab is asked
  );
  await worker.press('play-pause');
  assert.deepEqual(worker.sent.map((s) => s.tabId), [2, 1, 3]);
});

test('a tab without the optional audible field never jumps ahead of a playing one', async () => {
  const worker = loadWorker(
    [
      { id: 1, lastAccessed: 999 }, // Chrome may omit `audible`
      { id: 2, audible: true, lastAccessed: 1 },
    ],
    () => undefined,
  );
  await worker.press('rewind');
  assert.deepEqual(worker.sent.map((s) => s.tabId), [2, 1]);
});

test('stops at the first tab that handles it, skipping tabs without our script', async () => {
  const worker = loadWorker([{ id: 1, audible: true }, { id: 2 }, { id: 3 }], (tab) => {
    if (tab.id === 1) throw new Error('Could not establish connection. Receiving end does not exist.');
    return tab.id === 2;
  });
  await worker.press('forward');
  assert.deepEqual(worker.sent.map((s) => s.tabId), [1, 2]);
});

test('skips sleeping tabs and does not wait on a tab that never answers', async () => {
  const worker = loadWorker(
    [
      { id: 1, audible: true, discarded: true },
      { id: 2, audible: true, frozen: true },
      { id: 3, lastAccessed: 300 }, // hangs
      { id: 4, lastAccessed: 200 },
    ],
    (tab) => (tab.id === 3 ? new Promise(() => {}) : tab.id === 4),
  );
  await worker.press('rewind');
  await new Promise((resolve) => setTimeout(resolve, 350));
  for (let i = 0; i < 10; i++) await setImmediate();
  assert.deepEqual(worker.sent.map((s) => s.tabId), [3, 4]);
});

test('a busy playing tab is not skipped in favour of another tab', async () => {
  const worker = loadWorker(
    [{ id: 1, audible: true }, { id: 2, lastAccessed: 999 }],
    (tab) => (tab.id === 1 ? new Promise(() => {}) : true),
  );
  await worker.press('play-pause');
  await new Promise((resolve) => setTimeout(resolve, 1600));
  for (let i = 0; i < 10; i++) await setImmediate();
  assert.deepEqual(worker.sent.map((s) => s.tabId), [1]);
});

test('RT-74: the audible tab gets a generous (bounded) deadline, so a late answer still acts; other tabs get a tight one', async () => {
  const audible = loadWorker([{ id: 1, audible: true }], () => true);
  const before = Date.now();
  await audible.press('rewind');
  assert.equal(audible.sent.length, 1);
  const slack = audible.sent[0].message.deadline - before;
  // ~10 s: generous enough that a busy playing tab answering seconds late still
  // acts, but bounded (not open-ended), so a long-forgotten key press can't
  // fire. (The window is wide enough to absorb the few ms the async send takes.)
  assert.ok(slack >= 9000 && slack <= 11_000, `audible deadline slack ${slack}ms`);

  const quiet = loadWorker([{ id: 1, audible: false }], () => true);
  const t0 = Date.now();
  await quiet.press('rewind');
  assert.ok(quiet.sent[0].message.deadline - t0 <= 1000, 'a non-audible tab gets a tight deadline');
});

test('tells the player which shortcut keys are assigned', async () => {
  const worker = loadWorker([], () => true);
  assert.deepEqual(await worker.ask({ type: 'get-shortcuts' }), {
    rewind: '⌃⇧J',
    'play-pause': '',
    _execute_action: '',
  });
});

test('ignores messages from anyone but the extension itself', async () => {
  const worker = loadWorker([], () => true);
  assert.equal(await worker.ask({ type: 'get-shortcuts' }, 'another-extension'), 'no reply');
  assert.equal(await worker.ask({ type: 'something-else' }), 'no reply');
});

test('does nothing when no ChatGPT tab is open', async () => {
  const worker = loadWorker([], () => true);
  await worker.press('rewind');
  assert.equal(worker.sent.length, 0);
});

test('manifest and package versions match', () => {
  const manifest = JSON.parse(readFileSync(new URL('manifest.json', root), 'utf8'));
  const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
  assert.equal(manifest.version, pkg.version);
});

test('manifest asks for no new permissions and every command is translated', () => {
  const manifest = JSON.parse(readFileSync(new URL('manifest.json', root), 'utf8'));
  // A new permission would disable the extension for existing users until
  // they accept it
  assert.equal(manifest.permissions, undefined);
  assert.deepEqual(manifest.host_permissions, ['https://chatgpt.com/*']);
  const commands = Object.values(manifest.commands);
  assert.ok(commands.filter((c) => c.suggested_key).length <= 4, 'Chrome allows at most 4 suggested keys');
  // Global commands would grab their keys in every other app on install
  assert.ok(commands.every((c) => !c.global));

  const keys = [manifest.name, manifest.description, ...commands.map((c) => c.description)]
    .map((value) => value.match(/^__MSG_(\w+)__$/)?.[1])
    .filter(Boolean);
  const locales = readdirSync(new URL('_locales', root), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  assert.equal(locales.length, 52);
  for (const locale of locales) {
    const messages = JSON.parse(readFileSync(new URL(`_locales/${locale}/messages.json`, root), 'utf8'));
    for (const key of keys) assert.ok(messages[key]?.message, `${locale} is missing ${key}`);
  }
});

test('no other permission, host or external entry point is declared', () => {
  const manifest = JSON.parse(readFileSync(new URL('manifest.json', root), 'utf8'));
  for (const key of ['optional_permissions', 'optional_host_permissions', 'externally_connectable', 'web_accessible_resources']) {
    assert.equal(manifest[key], undefined, key);
  }
  for (const script of manifest.content_scripts) assert.deepEqual(script.matches, ['https://chatgpt.com/*']);
});

test('the source makes no network calls of its own', () => {
  const sources = readdirSync(new URL('src', root)).filter((name) => name.endsWith('.ts'));
  for (const name of sources) {
    const text = readFileSync(new URL(`src/${name}`, root), 'utf8').replace(/\/\/.*$/gm, '');
    for (const call of ['XMLHttpRequest', 'sendBeacon', 'WebSocket', 'EventSource', 'importScripts', 'new Image(']) {
      assert.ok(!text.includes(call), `${name} uses ${call}`);
    }
    // The player and the service worker call fetch() nowhere: the player asks
    // ChatGPT's page (via the interceptor) to make every request. The
    // interceptor's own fetch calls — ChatGPT's read-aloud pass-through and the
    // backup-Read-aloud path — are pinned exactly by the two tests below.
    if (name === 'interceptor.ts') continue;
    const fetches = text.match(/\bfetch\s*\(/g) ?? [];
    assert.equal(fetches.length, 0, `${name} calls fetch() directly`);
  }
});

test('protocol constants match between the interceptor and the player', () => {
  const read = (name) => readFileSync(new URL(`src/${name}`, root), 'utf8');
  const constant = (text, key) => text.match(new RegExp(`const ${key} = '([^']+)'`))?.[1];
  for (const key of ['MESSAGE_SOURCE', 'AUDIO_ELEMENT_ID', 'MEDIA_TITLE']) {
    const value = constant(read('interceptor.ts'), key);
    assert.ok(value, key);
    assert.equal(constant(read('index.ts'), key), value, key);
  }
});

test('message lookup and protocol stay in step between the interceptor and the player', () => {
  const read = (name) => readFileSync(new URL(`src/${name}`, root), 'utf8');
  const interceptor = read('interceptor.ts');
  const player = read('index.ts');
  const number = (text, key) => text.match(new RegExp(`const ${key} = ([0-9_]+);`))?.[1];
  // Both sides build the selector from a list of the same message-id attributes
  const attrs = (text, key) => {
    const list = text.match(new RegExp(`const ${key} = \\[([^\\]]+)\\]`))[1];
    return [...list.matchAll(/'([^']+)'/g)].map((match) => match[1]);
  };
  const attributes = attrs(interceptor, 'MESSAGE_ID_ATTRIBUTES');
  assert.ok(attributes.length >= 3, 'attribute list found');
  assert.deepEqual(attrs(player, 'MESSAGE_ID_ATTRS'), attributes, 'player and interceptor share the attribute list');
  for (const key of ['MESSAGE_ID_SEARCH_DEPTH', 'MENU_CLICK_WINDOW_MS']) {
    assert.ok(number(interceptor, key), key);
    assert.equal(number(player, key), number(interceptor, key), key);
  }
  // The message types the interceptor sends are exactly those the player reads
  // (both sides declare them as a `type:` union)
  const union = (text, anchor) => {
    const from = text.indexOf(anchor);
    assert.ok(from >= 0, anchor);
    const block = text.slice(from).match(/type:\s*((?:\s*\|\s*'[A-Z_]+')+)/)[1];
    return [...block.matchAll(/'([A-Z_]+)'/g)].map((match) => match[1]).sort();
  };
  const sent = union(interceptor, 'function postToContentScript(');
  assert.ok(sent.length >= 6, 'interceptor message types found');
  assert.deepEqual(union(player, 'source: string;'), sent);
});

test("the interceptor's network calls are only ChatGPT's own requests (passed through, or the backup read-aloud it originates)", () => {
  const text = readFileSync(new URL('src/interceptor.ts', root), 'utf8').replace(/\/\/.*$/gm, '');
  // One saved reference to the real fetch, used in exactly five places: the
  // plain pass-through, the detached read-aloud download, and the two backup
  // helper GETs (session token and voice settings).
  assert.equal((text.match(/\boriginalFetch\b/g) ?? []).length, 5);
  // Lowercase `fetch` appears only as `window.fetch`, read to save it and then
  // replaced. The backup synthesize request goes through our own saved
  // `wrappedFetch` reference (so a script that later replaces window.fetch can
  // never see the session token), not through window.fetch.
  assert.equal((text.match(/\bfetch\b/g) ?? []).length, 2);
  assert.equal((text.match(/\bwrappedFetch\b/g) ?? []).length, 3); // defined, assigned to window.fetch, called by the backup path
  assert.equal((text.match(/originalFetch\.call\(this, input, init\)/g) ?? []).length, 1);
  assert.equal((text.match(/originalFetch\.call\(this, ourInput, ourInit\)/g) ?? []).length, 1);
});

test("the interceptor only ever hits ChatGPT's own three fixed paths", () => {
  const text = readFileSync(new URL('src/interceptor.ts', root), 'utf8').replace(/\/\/.*$/gm, '');
  // Every ChatGPT API path the interceptor references, and no others: the
  // read-aloud synthesize path, plus the session-token and voice-settings GETs
  // the backup path uses. All three are same-origin GETs on chatgpt.com.
  const paths = [...text.matchAll(/'(\/(?:backend-api|api)\/[^']*)'/g)].map((m) => m[1]).sort();
  assert.deepEqual(paths, ['/api/auth/session', '/backend-api/settings/user', '/backend-api/synthesize']);
  // The backup synthesize request is built only from the fixed path with encoded
  // params (never a caller-supplied URL), and sends the session token as a
  // bearer header.
  assert.ok(text.includes("new URL(SYNTHESIZE_PATH, window.location.origin)"), 'synthesize URL built from the fixed path');
  assert.ok(text.includes('Authorization: `Bearer ${token}`'), 'session token sent as a bearer header');
  // Message and conversation ids are validated so the request can never be
  // steered to an arbitrary URL, and the path check guards the origin.
  assert.ok(/ID_PATTERN\s*=\s*\/\^\[0-9a-f-\]\{8,64\}\$\/i/.test(text), 'ids validated against a bounded UUID-shaped pattern');
});

test('privacy.md and README disclose the backup Read aloud behaviour and the in-memory-only token', () => {
  const privacy = readFileSync(new URL('privacy.md', root), 'utf8');
  // The feature, the fixed request, that the in-page script makes it, and the
  // in-memory-only, never-stored/logged token (the exact security wording).
  assert.match(privacy, /backup Read aloud button/i, 'privacy names the backup button');
  assert.match(privacy, /\/backend-api\/synthesize/, 'privacy names the synthesize request');
  assert.match(privacy, /only to chatgpt\.com/i, 'privacy: requests go only to chatgpt.com');
  assert.match(privacy, /made by the extension's in-page script/i, 'privacy: the in-page script makes the request');
  assert.match(
    privacy,
    /keeps it only in that tab's memory until the tab is closed or reloaded; it is never stored, logged, or handed to any other part of the extension or any other site/i,
    'privacy: the exact session-token guarantee',
  );
  // The native-toolbar marker is the sixth stored item (owner decision) — named
  // in privacy.md with its purpose.
  assert.match(privacy, /chatgpt-read-aloud-controls:nativeToolbar/, 'privacy names the native-toolbar marker key');
  assert.match(privacy, /six small pieces/i, 'privacy counts six stored items');
  const readme = readFileSync(new URL('README.md', root), 'utf8');
  // The old blanket "does not access authentication tokens" claim is now false
  // and must be gone; the honest session-token disclosure must be present.
  assert.ok(!/access authentication tokens/i.test(readme), 'README drops the stale "no auth tokens" claim');
  assert.match(readme, /Does not store, log, or transmit your session token/i, 'README discloses the session-token handling');
  assert.match(readme, /never sends it anywhere but `?chatgpt\.com/i, 'README: token never sent anywhere but chatgpt.com');
  assert.match(readme, /originate/i, 'README says the interceptor can originate the request');
});

test('the docs name the version being shipped', () => {
  const { version } = JSON.parse(readFileSync(new URL('manifest.json', root), 'utf8'));
  assert.equal(JSON.parse(readFileSync(new URL('package.json', root), 'utf8')).version, version);
  const doc = (name) => readFileSync(new URL(name, root), 'utf8');
  assert.match(doc('privacy.md'), new RegExp(`\\(v${version.replace(/\./g, '\\.')}\\)`), 'privacy.md date line');
  assert.match(doc('README.md'), new RegExp(`### v${version.replace(/\./g, '\\.')} \\(Latest\\)`), 'README changelog');
  assert.match(doc('chrome-web-store-summary.md'), new RegExp(`What's New in ${version.replace(/\./g, '\\.')}`), "store What's New");
});
