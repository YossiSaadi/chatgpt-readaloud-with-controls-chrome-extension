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
//   commands:false — a browser with no shortcuts at all (chrome.commands missing)
//   create — what chrome.tabs.create does (default: succeeds)
//   userAgent / brands — which browser the worker runs in
function loadWorker(tabs, reply, { commands = true, create = async () => ({}), userAgent = 'Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36', brands } = {}) {
  const queries = [];
  const sent = [];
  const created = [];
  let onCommand;
  let onMessage;
  const chrome = {
    runtime: { id: 'our-extension', onMessage: { addListener: (listener) => (onMessage = listener) } },
    commands: commands && {
      onCommand: { addListener: (listener) => (onCommand = listener) },
      getAll:
        commands === 'failing'
          ? async () => {
              throw new Error('unavailable');
            }
          : async () => [
              { name: 'rewind', shortcut: '⌃⇧J' },
              { name: 'play-pause', shortcut: '' }, // unassigned
              { name: '_execute_action', shortcut: '' },
            ],
    },
    tabs: {
      create: async (properties) => {
        created.push(JSON.parse(JSON.stringify(properties)));
        return create(properties);
      },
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
  if (!commands) delete chrome.commands;
  const navigator = { userAgent, ...(brands ? { userAgentData: { brands } } : {}) };
  // The worker's waits run on the test's say-so (RT-107): each is recorded
  // with its length, and elapse() lets them all run out. No test waits for
  // real, so none depends on how busy the machine is.
  const waits = [];
  const fakeSetTimeout = (callback, ms) => waits.push({ callback, ms });
  vm.runInNewContext(code, { chrome, exports: {}, setTimeout: fakeSetTimeout, navigator, URL });
  const settle = async () => {
    for (let i = 0; i < 10; i++) await setImmediate();
  };
  const press = async (command) => {
    onCommand(command);
    await settle();
  };
  const elapse = async () => {
    for (const wait of waits.splice(0)) wait.callback();
    await settle();
  };
  // Returns the reply, or 'no reply' if the listener declined the message
  // `sender` is an extension id, or a whole sender object
  const ask = (message, sender = 'our-extension') =>
    new Promise((resolve) => {
      const from = typeof sender === 'string' ? { id: sender } : sender;
      const async = onMessage(message, from, (value) => resolve(JSON.parse(JSON.stringify(value ?? null))));
      if (async !== true) resolve('no reply');
    });
  return { press, queries, sent, ask, created, waits, elapse };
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
  assert.deepEqual(worker.sent.map((s) => s.tabId), [3], 'still waiting on the tab that hangs');
  assert.deepEqual(worker.waits.map((wait) => wait.ms), [300], 'for 300 ms');
  await worker.elapse();
  assert.deepEqual(worker.sent.map((s) => s.tabId), [3, 4]);
});

test('a busy playing tab is not skipped in favour of another tab', async () => {
  const worker = loadWorker(
    [{ id: 1, audible: true }, { id: 2, lastAccessed: 999 }],
    (tab) => (tab.id === 1 ? new Promise(() => {}) : true),
  );
  await worker.press('play-pause');
  assert.deepEqual(worker.waits.map((wait) => wait.ms), [1500], 'the playing tab gets longer');
  await worker.elapse(); // it never answers
  assert.deepEqual(worker.sent.map((s) => s.tabId), [1]);
  assert.equal(worker.waits.length, 0, 'and nothing else is waited for');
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

// ---- Opening the browser's shortcut settings for the player (RT-106, RT-124) ----

// The player's own tab: our content script in the top frame of a ChatGPT page
const PLAYER_TAB = {
  id: 'our-extension',
  frameId: 0,
  url: 'https://chatgpt.com/c/abc',
  tab: { id: 7, index: 3, windowId: 2 },
};

test('shortcut settings: opens the browser page next to the player’s tab, with no permission', async () => {
  const worker = loadWorker([], () => true);
  assert.equal(await worker.ask({ type: 'open-shortcut-settings' }, PLAYER_TAB), true);
  assert.deepEqual(worker.created, [{ url: 'chrome://extensions/shortcuts', index: 4, windowId: 2, openerTabId: 7 }]);
});

test('shortcut settings: Edge gets its own address (by brand or by user agent)', async () => {
  const byBrand = loadWorker([], () => true, { brands: [{ brand: 'Chromium' }, { brand: 'Microsoft Edge' }] });
  await byBrand.ask({ type: 'open-shortcut-settings' }, PLAYER_TAB);
  assert.equal(byBrand.created[0].url, 'edge://extensions/shortcuts');
  const byAgent = loadWorker([], () => true, { userAgent: 'Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0' });
  await byAgent.ask({ type: 'open-shortcut-settings' }, PLAYER_TAB);
  assert.equal(byAgent.created[0].url, 'edge://extensions/shortcuts');
  // Other Chromium browsers (and a brand list without Edge) use chrome://
  const other = loadWorker([], () => true, { brands: [{ brand: 'Chromium' }, { brand: 'Brave' }] });
  await other.ask({ type: 'open-shortcut-settings' }, PLAYER_TAB);
  assert.equal(other.created[0].url, 'chrome://extensions/shortcuts');
});

test('shortcut settings: only our own content script in the top frame of a ChatGPT tab may ask', async () => {
  const worker = loadWorker([], () => true);
  const refused = [
    { ...PLAYER_TAB, id: 'another-extension' },
    { ...PLAYER_TAB, tab: undefined }, // not a tab (another extension page)
    { ...PLAYER_TAB, frameId: 3 }, // an embedded frame
    { ...PLAYER_TAB, url: 'https://chatgpt.com.evil.example/c/abc' },
    { ...PLAYER_TAB, url: 'http://chatgpt.com/c/abc' },
    { ...PLAYER_TAB, url: 'not a url' },
    { ...PLAYER_TAB, url: undefined },
  ];
  for (const sender of refused) {
    assert.equal(await worker.ask({ type: 'open-shortcut-settings' }, sender), 'no reply', JSON.stringify(sender));
  }
  assert.deepEqual(worker.created, [], 'nothing was opened');
});

test('shortcut settings: the address is fixed; nothing in the message can change what opens', async () => {
  const worker = loadWorker([], () => true);
  await worker.ask({ type: 'open-shortcut-settings', url: 'https://example.com/', index: 99, active: false }, PLAYER_TAB);
  assert.deepEqual(worker.created, [{ url: 'chrome://extensions/shortcuts', index: 4, windowId: 2, openerTabId: 7 }]);
  // The worker opens a tab from this one place only, and only at those two addresses
  const text = readFileSync(new URL('src/background.ts', root), 'utf8');
  assert.equal((text.match(/tabs\.create\(/g) ?? []).length, 1);
  assert.deepEqual(
    [...text.matchAll(/'([a-z]+:\/\/[^']+)'/g)].map((match) => match[1]).sort(),
    ['chrome://extensions/shortcuts', 'edge://extensions/shortcuts', 'https://chatgpt.com', 'https://chatgpt.com/*'],
  );
});

test('shortcut settings: a browser that cannot open the page answers false, quietly', async () => {
  const failing = loadWorker([], () => true, {
    create: async () => {
      throw new Error('Cannot navigate to this URL');
    },
  });
  assert.equal(await failing.ask({ type: 'open-shortcut-settings' }, PLAYER_TAB), false);
  // No shortcuts in this browser at all (some Android browsers): the worker
  // still loads, opens nothing, and tells the player the keys are unknown
  const none = loadWorker([], () => true, { commands: false });
  assert.equal(await none.ask({ type: 'open-shortcut-settings' }, PLAYER_TAB), false);
  assert.deepEqual(none.created, []);
  assert.equal(await none.ask({ type: 'get-shortcuts' }), null);
});

test('assigned keys: a failed lookup answers "unknown" (null), never "all unassigned"', async () => {
  const worker = loadWorker([], () => true, { commands: 'failing' });
  assert.equal(await worker.ask({ type: 'get-shortcuts' }), null);
});

test('1.9.0 shortcuts are kept: each of the four commands reaches the player under its own name', async () => {
  const manifest = JSON.parse(readFileSync(new URL('manifest.json', root), 'utf8'));
  const kept = ['rewind', 'play-pause', 'forward', 'back-to-reading'];
  assert.deepEqual(Object.keys(manifest.commands).slice(0, 4), kept);
  assert.deepEqual(
    kept.map((name) => manifest.commands[name].suggested_key),
    ['J', 'K', 'L', 'H'].map((key) => ({ default: `Alt+Shift+${key}`, mac: `MacCtrl+Shift+${key}` })),
  );
  const worker = loadWorker([{ id: 1, audible: true }], () => true);
  for (const name of Object.keys(manifest.commands)) await worker.press(name);
  assert.deepEqual(worker.sent.map((s) => s.message.command), [...kept, 'previous-reply', 'next-reply']);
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
    // The only fetch is ChatGPT's own, passed through by the interceptor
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

test("the interceptor's only network calls are ChatGPT's own requests, passed through", () => {
  const text = readFileSync(new URL('src/interceptor.ts', root), 'utf8').replace(/\/\/.*$/gm, '');
  // One saved reference, called in exactly two places: the plain pass-through
  // and the detached read-aloud download (same URL and request data)
  assert.equal((text.match(/\boriginalFetch\b/g) ?? []).length, 3);
  // ...and window.fetch is read only to save and replace it (no aliasing)
  assert.equal((text.match(/\bfetch\b/g) ?? []).length, 2);
  assert.equal((text.match(/originalFetch\.call\(this, input, init\)/g) ?? []).length, 1);
  assert.equal((text.match(/originalFetch\.call\(this, ourInput, ourInit\)/g) ?? []).length, 1);
  // Counting call sites is not enough: a retry loop around the one call would
  // still count as one (RT-109). So the download is also pinned in shape: it is
  // one straight-line `try` at the top of download(), with no loop or timer
  // ahead of it, and download() itself runs once per request, at the top level
  // of the fetch wrapper. (What actually goes out on every failure is counted
  // in tests/interceptor.test.mjs, "RT-109".)
  const from = text.indexOf('const download = async (): Promise<Response> => {');
  const to = text.indexOf('originalFetch.call(this, ourInput, ourInit)');
  assert.ok(from > 0 && to > from, 'download() holds the detached call');
  const lead = text.slice(from, to);
  assert.doesNotMatch(lead, /\b(for|while|do)\b\s*[({]|setTimeout|setInterval|\.then\(/, 'nothing loops or schedules around the request');
  assert.match(text.slice(0, to), /\n {4}try \{\n {6}response = await $/, 'the request is one awaited statement');
  assert.equal((text.match(/\bdownload\s*\(/g) ?? []).length, 1, 'download() is called from one place');
  assert.match(text, /\n {2}const work = download\(\);\n/, 'called once, at the top level of the wrapper');
  // No call site re-enters the patched fetch either (a retry through window.fetch)
  assert.doesNotMatch(text, /window\.fetch\s*\(|\bfetch\.(call|apply)\b/);
});

test('the docs name the version being shipped', () => {
  const { version } = JSON.parse(readFileSync(new URL('manifest.json', root), 'utf8'));
  assert.equal(JSON.parse(readFileSync(new URL('package.json', root), 'utf8')).version, version);
  const doc = (name) => readFileSync(new URL(name, root), 'utf8');
  assert.match(doc('privacy.md'), new RegExp(`\\(v${version.replace(/\./g, '\\.')}\\)`), 'privacy.md date line');
  assert.match(doc('README.md'), new RegExp(`### v${version.replace(/\./g, '\\.')} \\(Latest\\)`), 'README changelog');
  assert.match(doc('chrome-web-store-summary.md'), new RegExp(`What's New in ${version.replace(/\./g, '\\.')}`), "store What's New");
});
