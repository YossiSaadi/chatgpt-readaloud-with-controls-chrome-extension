// Service worker. It forwards keyboard shortcuts (manifest "commands") to the
// ChatGPT tab that holds the read-aloud audio, tells the player which keys
// are assigned (for its tips, tooltips and Shortcuts list), and opens the
// browser's shortcut settings when the player's "Change shortcuts" is pressed.
// It keeps no state, and stores or sends nothing.
//
// A shortcut can fire while the user is in another tab, or — when set to
// Global at chrome://extensions/shortcuts — in another app, so we can't target
// the active tab. Instead we ask each ChatGPT tab in turn, the one playing
// sound first, and stop at the first that has a clip and handles the command.
// Querying by URL needs only our existing chatgpt.com host permission.

const CHATGPT_TABS = 'https://chatgpt.com/*';
const CHATGPT_ORIGIN = 'https://chatgpt.com';
// Where the browser lists this extension's shortcuts. Edge documents its own
// scheme; the other Chromium browsers accept chrome:// under their own name.
const SHORTCUT_SETTINGS = 'chrome://extensions/shortcuts';
const EDGE_SHORTCUT_SETTINGS = 'edge://extensions/shortcuts';
// A tab that doesn't answer in time (e.g. frozen) is skipped. The playing tab
// gets longer (its page may be busy streaming a reply), and if it still doesn't
// answer we stop there rather than act on another tab's clip as well.
const REPLY_TIMEOUT_MS = 300;
const AUDIBLE_REPLY_TIMEOUT_MS = 1500;
// How stale an audible tab's answer may be and still act. We never move past
// the playing tab, so it gets a generous deadline (not none): a busy tab can
// still act when it catches up, but can't act minutes later on a key press the
// user has forgotten (RT-74).
const AUDIBLE_COMMAND_DEADLINE_MS = 10_000;
const TIMED_OUT = Symbol('timed out');

// Some browsers that run extensions have no shortcuts at all (chrome.commands
// is missing on some Android ones): the rest of the worker must still load.
chrome.commands?.onCommand.addListener((command) => {
  void sendToPlayer(command);
});

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id) return;
  // The player asks for the user's actual shortcut keys, to show them in its
  // tips, tooltips and Shortcuts list (content scripts can't read
  // chrome.commands). null means "unknown", which the player must not show
  // as "not set".
  if (message?.type === 'get-shortcuts') {
    if (!chrome.commands?.getAll) {
      reply(null);
      return;
    }
    chrome.commands
      .getAll()
      .then((commands) => reply(Object.fromEntries(commands.map((c) => [c.name ?? '', c.shortcut ?? '']))))
      .catch(() => reply(null));
    return true; // replies asynchronously
  }
  // "Change shortcuts" in the player: open the browser's own settings page
  // (a content script cannot open chrome:// itself). Only for our content
  // script in the top frame of a ChatGPT tab, and only ever at the fixed
  // address: nothing from the message is used.
  if (message?.type === 'open-shortcut-settings') {
    const tab = sender.tab;
    if (!tab || sender.frameId !== 0 || !isChatGptUrl(sender.url)) return;
    // No shortcuts in this browser: there is no page to open
    if (!chrome.commands?.getAll) {
      reply(false);
      return;
    }
    // chrome.tabs.create needs no permission. The page opens next to the
    // ChatGPT tab, which becomes its opener, so closing it returns there.
    // On false the player says where to look instead.
    const place = { index: tab.index + 1, windowId: tab.windowId, openerTabId: tab.id };
    try {
      const opening = chrome.tabs.create({ url: shortcutSettingsUrl(), ...place });
      opening.then(() => reply(true)).catch(() => reply(false));
    } catch {
      reply(false); // no such API in this browser
    }
    return true;
  }
});

function isChatGptUrl(url: string | undefined): boolean {
  try {
    return new URL(url ?? '').origin === CHATGPT_ORIGIN;
  } catch {
    return false;
  }
}

function shortcutSettingsUrl(): string {
  const brands = (navigator as Navigator & { userAgentData?: { brands?: { brand: string }[] } }).userAgentData?.brands;
  const edge = brands?.some(({ brand }) => brand === 'Microsoft Edge') || /\bEdg\//.test(navigator.userAgent);
  return edge ? EDGE_SHORTCUT_SETTINGS : SHORTCUT_SETTINGS;
}

async function sendToPlayer(command: string): Promise<void> {
  const tabs = await chrome.tabs.query({ url: CHATGPT_TABS });
  // Playing (audible) tabs first, then the most recently used
  tabs.sort(
    (a, b) =>
      Number(b.audible === true) - Number(a.audible === true) || (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0),
  );
  for (const tab of tabs) {
    // Discarded and frozen tabs hold no playing clip and may never answer
    // (`frozen` exists from Chrome 132; undefined before)
    if (tab.id === undefined || tab.discarded || (tab as { frozen?: boolean }).frozen) continue;
    try {
      // The content script replies true only if it has a clip, or one loading
      const audible = tab.audible === true;
      const timeout = audible ? AUDIBLE_REPLY_TIMEOUT_MS : REPLY_TIMEOUT_MS;
      // Every tab gets a deadline past which it ignores the command. A
      // non-audible tab's is tight (we may move on to another tab); the audible
      // tab's is generous, since we never move past it and a busy tab may answer
      // late — but bounded, so a long-forgotten key press can't fire (RT-74).
      const deadline = Date.now() + (audible ? AUDIBLE_COMMAND_DEADLINE_MS : timeout);
      const message = { command, deadline };
      const handled = await Promise.race([
        chrome.tabs.sendMessage(tab.id, message, { frameId: 0 }),
        new Promise((resolve) => setTimeout(() => resolve(TIMED_OUT), timeout)),
      ]);
      if (handled === true || (handled === TIMED_OUT && audible)) return;
    } catch {
      // No content script there (opened before install/update)
    }
  }
}

export {};
