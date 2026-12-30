# ChatGPT Read Aloud with Controls Chrome Extension

A Chrome extension that enhances ChatGPT's read-aloud feature with a custom audio player providing advanced playback controls and seamless integration.

_Not affiliated with or endorsed by OpenAI. ChatGPT is a trademark of OpenAI._

![ChatGPT Audio Player](public/readme.png)

## 🌟 Key Features

### 🎵 **Advanced Audio Player**

- **Floating Interface**: Beautiful, non-intrusive player that appears at the top of the screen
- **Starts right away**: The player appears as soon as you click Read aloud, and the audio plays while it is still downloading
- **Smart State Management**: Completely resets between different audio sessions
- **Smooth Animations**: Fade-in/slide-down effects with professional polish

### ⏯️ **Comprehensive Playback Controls**

- **Play/Pause**: Large, prominent button with visual state changes
- **Skip Controls**: skip back and forward by 5, 10, 15 or 30 seconds
- **Previous / Next Reply**: jump to the reply before or after the one being read
- **Follow along**: the sentence being read is highlighted and the page scrolls to keep it in view — now even while the clip is still downloading (scroll yourself to pause following; a "Back to reading" chip jumps back). Alt+click (Option+click on Mac) a sentence to play from there, or step by sentence with ⏮/⏭ and Shift+←/→. Off for replies with code, tables, math, or mostly numbers and links; a toggle turns it off
- **Speed Control**: 0.25x–3x, opened by hover, click, tap or keyboard; remembered for the next clip
- **Progress Bar**: Click-to-seek with real-time position updates
- **Volume Control**: Native slider with mute toggle button
- **Download Audio**: Save the clip as an `.aac` file once it has loaded
- **Instant Replay**: Read aloud the same message again — even after closing the player — without a page refresh or a new download
- **Movable, folding player**: Drag it anywhere — its position is remembered. It folds to a mini player when idle and grows back on hover

### 🎯 **Intelligent Integration**

- **In-Page Audio Capture**: Observes the audio request ChatGPT's own page makes for read-aloud and plays it through the extension's player — no extra permissions needed
- **No Double Audio**: ChatGPT's own playback ends immediately while the extension's player takes over
- **Auto-Reset**: Completely resets player state when switching between different audio

### 🚀 **Smart Control Management**

- **Usable While Loading**: Audio starts as it arrives, and play/pause, skip and speed work from the first second; only the total time waits for the whole clip
- **Loading States**: Clear visual feedback during audio loading and streaming
- **Error Handling**: Graceful fallback when audio fails to load
- **Conversation Navigation**: Keeps playing when you switch conversations — the player stays open until you close it or the clip ends

## 🛠️ **Installation**

### From Chrome Web Store

1. Visit the [Chrome Web Store](https://chromewebstore.google.com/detail/chatgpt-read-aloud-with-controls/bgilonanhcpkjfeldiaalcnmilafljac)
2. Click "Add to Chrome"
3. Click "Add Extension" in the popup

### From Source

1. **Clone the repository**:

   ```bash
   git clone https://github.com/YossiSaadi/chatgpt-readaloud-with-controls-chrome-extension.git
   cd chatgpt-readaloud-with-controls-chrome-extension
   ```

2. **Install dependencies**:

   ```bash
   pnpm install
   ```

3. **Build the extension**:

   ```bash
   pnpm build
   ```

4. **Load in Chrome**:
   - Open Chrome and navigate to `chrome://extensions/`
   - Enable "Developer mode" (toggle in top-right)
   - Click "Load unpacked" and select the `dist` folder

   The manifest keeps the Chrome Web Store extension ID, so the local build replaces an installed store copy instead of running a second audio interceptor alongside it.

## 🎮 **Usage Guide**

### Basic Usage

1. Navigate to [ChatGPT](https://chatgpt.com)
2. Find any assistant response with a read-aloud button (🔊)
3. Click the read-aloud button
4. The custom player appears immediately at the top-center of the screen
5. Use the enhanced controls for full audio management

### Player Controls

#### **Main Controls**

- **Play/Pause Button**: Round button with a progress ring while it plays
- **Skip Backward / Forward**: About 10 seconds, landing at the start of a phrase. Choose 5, 10, 15 or 30 seconds under the speeds in the speed menu; the shortcuts, arrow keys and media skip keys follow it
- **Previous / Next Reply**: Starts the reply before or after the one being read, by pressing ChatGPT's own Read aloud on it. Dimmed when there is none on that side of the page
- **Seek by text (Follow along)**: Alt+click (Option+click on Mac) a sentence in the reply being read to play from there; hold Alt/Option to preview which sentence a click would play; the sentence being read is highlighted and the page scrolls to keep it in view (scroll yourself to pause following — a "Back to reading" chip brings you back). The Follow along toggle (on by default) turns it off. Available once the clip has loaded, and not for replies with code, tables, math, or mostly numbers and links
- **Mini player**: Left alone for 1.5 seconds the player folds to play, time, Autoplay and close; hover it (or Tab into it) to unfold

#### **Speed Control**

- **Click or hover the speed button** (1x) to see the dropdown
- **Select from**: 0.25x, 0.5x, 0.75x, 1x, 1.25x, 1.5x, 1.75x, 2x, 2.5x, 3x
- **Visual feedback**: Checkmark indicates current selection

#### **Progress Control**

- **Click anywhere** on the progress bar to seek to that position
- **Real-time updates** show current playback position
- **Time display**: Shows current time / total duration

#### **Volume Control**

- **Volume button**: Click to toggle mute/unmute
- **Volume slider**: Drag or click to adjust volume level

#### **Keyboard Shortcuts & Media Keys**

| Shortcut (Windows / Linux) | Mac | Action |
| :--- | :--- | :--- |
| <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>J</kbd> | <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>J</kbd> | Rewind 10 seconds |
| <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>K</kbd> | <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>K</kbd> | Play / pause |
| <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>L</kbd> | <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>L</kbd> | Forward 10 seconds |
| <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>H</kbd> | <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>H</kbd> | Back to reading: scroll to the sentence being read (needs Follow along) |

- **Work from any tab**: shortcuts reach the ChatGPT tab that's playing, even while you're in another tab
- **Work from any app**: open `chrome://extensions/shortcuts` (Edge: `edge://extensions/shortcuts`) and set a shortcut's scope to **Global**. A Global shortcut is taken from every other app, so pick a combination you don't use elsewhere. Global shortcuts aren't available on ChromeOS
- **Change keys** on the same page. If a default key is already used by another extension, Chrome leaves it unassigned — pick your own there
- **See your keys in the player**: each button's tooltip shows the key assigned to it, and **Shortcuts** in the player lists them all (an unassigned one says "Not set"), with a **Change shortcuts** button that opens that settings page
- **Previous / Next reply**: shortcuts without a default key (Chrome allows an extension only four). Set your own at `chrome://extensions/shortcuts`
- **Skip length**: Rewind and Forward move by the length you chose (10 seconds unless you change it). The browser's own shortcuts page always says 10
- **Arrow keys**: while focus is inside the player, <kbd>←</kbd> and <kbd>→</kbd> skip 10 seconds back and forward. On the progress slider the arrows keep their own steps
- **Media keys**: ⏯ plays/pauses; ⏮/⏭ step to the previous/next sentence when Follow along is available for the reply, otherwise skip ±10 seconds (Shift+←/→ on the progress slider do the same) — on keyboards, headsets, macOS Now Playing and the Windows media overlay
- After updating, reload any ChatGPT tab that was already open. Until you do, shortcuts don't reach that tab, and the player says "Reload this page to use shortcuts"

#### **Close Control**

- **X button**: Stops audio and closes player
- **Always available**: Even when other controls are disabled

### Smart Features

#### **Immediate Response**

- Player appears instantly when you click read-aloud
- Initially disabled (grayed out) while audio loads
- Smoothly enables when audio is ready

#### **Controls While Loading**

- Playback starts as soon as the first audio arrives; play/pause, skip and speed work right away
- The total time shows –:–– until the whole clip has arrived, and you can seek within what has loaded so far
- Download becomes available when the clip is complete

#### **State Reset**

- Each new read-aloud click completely resets the player
- No leftover data from previous audio sessions
- Consistent, predictable behavior

#### **Autoplay**

- Turn on the Autoplay switch in the player and it keeps reading: when a clip ends, the next reply on the page starts by itself
- It also reads brand-new replies — send a prompt and, once ChatGPT finishes generating the reply (including the very first reply of a new chat), the extension starts reading it automatically (a new reply that arrives while a clip is still playing simply waits its turn, so your current audio is never cut off)
- With ChatGPT open in more than one tab, only one tab reads at a time: a new reply waits while another tab is playing and is read when that audio ends (not when you pause it). A reply you click yourself plays at once
- It reads a reply only when it actually saw ChatGPT generate it in the conversation you're in — so it never re-reads a reply that was already on the page, a reply that loads when you switch chats, or one you reach with the branch arrows
- Clicks ChatGPT's own Read aloud — never a Copy or feedback button — and works if Read aloud is under the "More actions" menu
- Off by default; your choice is remembered

## 🔧 **Development**

### Scripts

```bash
pnpm dev          # Development build with watch mode
pnpm build        # Production build (cleans dist automatically)
pnpm build:zip    # Versioned ZIP for the Chrome Web Store
pnpm clean        # Clean build directory
pnpm test         # Run regression tests
pnpm lint         # Run ESLint
pnpm type-check   # Run TypeScript type checking
pnpm lane:playback  # Real-Chrome playback test (needs Google Chrome; run pnpm build first)
pnpm lane           # Real-Chrome check of the pause analysis (same needs)
```

`pnpm build:zip` creates `chatgpt-readaloud-with-controls-chrome-extension-<version>.zip`
in the repository root, with `manifest.json` at the archive root. The ZIP's manifest has
the `key` field removed (the Web Store rejects it); `dist/` keeps it so an unpacked build
uses the store's extension ID. Keep the versions in
`package.json` and `manifest.json` in sync before building a release.

#### Real-Chrome lanes

`pnpm test` runs on fakes, which cannot stall, drop a connection or refuse to start audio.
Two scripts run the built extension in headless Google Chrome instead. Both need Google
Chrome (plain Chromium has no AAC decoder), read `dist/`, talk only to a server they start
on `127.0.0.1`, never open chatgpt.com, and stop only the Chrome they started. CI runs both
in its `playback` job, beside the main checks.

- `pnpm lane:playback` (`scripts/playback-lane.mjs`, about a minute) plays clips through
  the real interceptor and player on a small stand-in page, with real mouse clicks. Its
  scenarios: a clip plays to its end and the player closes; a download that drops plays out
  what arrived and then shows the error; a stall shows "Buffering…" and resumes; a stall
  that never recovers; a 429; Try again after a failure (it presses the page's own Read
  aloud once, and one new request follows); an empty 200; replay from memory; Close while
  downloading; a newer read-aloud replacing an older one; the play button after the browser
  blocked autoplay; the ±10 s buttons; Previous / Next reply, also while loading, and a 30 s skip; and a hidden tab that keeps downloading, playing and
  taking the play/pause and rewind shortcuts; resuming after a drop (a little before where
  it stopped, one new request, nothing played from the beginning), a new clip shorter than
  that point, and a second failure; Copy details; saved settings before the first sound; a
  Read aloud pressed before the player loaded; and an exception in the extension's own
  playback setup; and a 20-minute clip, longer than the browser can buffer, with a jump, Home,
  End and a broken download. Every scenario also counts the audio requests
  that reached the server, so a retry or re-download by the extension fails it.
  `--list` names the scenarios and `--only drop,stall` runs some of them. A failed scenario
  is tried once more, and the output says so when that happens. A scenario the browser
  cannot show is reported as `SKIP` with the reason, never as a pass.
- `pnpm lane` (`scripts/browser-lane.mjs`, about 10 seconds) checks the while-streaming
  pause analysis against a real AAC decode.

Set `CHROME_PATH` to use another Chrome. What the playback lane cannot show: real sound
output (it plays into a null device), ChatGPT's real page and server, the much harder timer
throttling of a tab hidden for minutes, a locked phone, and hardware media keys.

### Project Structure

```
├── src/
│   ├── background.ts      # Service worker: routes keyboard shortcuts to the ChatGPT tab
│   ├── index.ts           # Content script: player UI and controls
│   └── interceptor.ts     # MAIN-world script: captures the read-aloud audio
├── _locales/              # 52 translations (generated by scripts/gen_locales.py)
├── scripts/
│   └── gen_locales.py     # Regenerates _locales/ and checks store length limits
├── public/
│   └── icons/            # Extension icons (16, 32, 48, 128px)
├── manifest.json         # Chrome extension manifest (V3)
├── package.json          # Dependencies and scripts
├── vite.config.ts        # Build configuration
├── tsconfig.json         # TypeScript configuration
└── README.md             # This file
```

### Architecture

#### **MAIN-World Interceptor (`src/interceptor.ts`)**

Runs in the page's MAIN world at `document_start` and patches `window.fetch`. When ChatGPT requests `/backend-api/synthesize` (its read-aloud audio), the interceptor:

- Streams the real `audio/aac` response into a hidden `<audio>` element (MediaSource) as it arrives, and keeps the full clip as a Blob for replay and download
- A very long clip (over about 10 MB, some 14 minutes or more) is more than the browser's MediaSource buffer holds: the element is then given a window of audio around the playhead, played audio is freed as playback moves on, and a seek outside the window is filled from the kept clip at the exact time — so the timeline, the duration and Follow along stay exact at any length
- Waits for the real audio download to finish before handing ChatGPT's own code a ~0.2s silent clip, so native playback cleanup cannot cut off that download
- Notifies the content script via `window.postMessage` (request started / completed / failed)
- Keeps recent clips per message, up to 48 MB in total (least recently used go first). ChatGPT replays a message from memory without a new request — and the copy it keeps is the silent clip — so when ChatGPT starts playback right after a click in a message we hold, with no request sent, the interceptor replays the real clip. Detection is by behavior, not button labels, so it works in every UI language

This replaced the old `<audio>`-element hijacking (ChatGPT's own audio element is detached from the page, so there is nothing to hijack) and the old `webRequest` background worker (the extension has no `webRequest` permission).

#### **Service Worker (`src/background.ts`)**

Wakes when a keyboard shortcut is pressed, or when the player asks which keys are assigned (to show them as loading tips). For a shortcut, it queries chatgpt.com tabs (allowed by the host permission alone — no `tabs` permission), tries the audible one first and then the most recently used, and sends the command to each until a content script that holds a clip replies. Commands are not declared `global`, so the extension never grabs keys system-wide unless the user opts in.

#### **Content Script (`src/index.ts`)**

- **ChatGPTReadAloudController**: Main class managing the entire player lifecycle
- **Player UI**: Creates and manages the floating, draggable player
- **Audio Binding**: Binds playback controls to the interceptor's audio element
- **Shortcuts & Media Session**: Handles shortcut commands from the worker, and registers media-key handlers (⏮/⏭ step by sentence when Follow along is available, else skip 10s) with a neutral title so the OS never shows the conversation's title
- **State Management**: Comprehensive state tracking, cleanup, and blob-URL lifecycle

#### **Key Classes and Methods**

**ChatGPTReadAloudController**:

- `constructor()`: Initializes observers and creates player UI
- `bindCompletedAudio()`: Binds the player to the interceptor's audio element for this request
- `resetToInitialState()`: Completely resets player between sessions
- `makePlayerDraggable()`: Dragging, with the position remembered
- `buildSeekMap()`: Maps the reply's sentences to times in the clip, for seek by text
- `showPlayer()`/`showPlayerDisabled()`: Controls player visibility and state

## 🎨 **Design Philosophy**

### **User Experience Principles**

- **Non-Intrusive**: Floating design doesn't interfere with ChatGPT's interface
- **Predictable**: Consistent behavior across all audio sessions
- **Responsive**: Immediate feedback for all user interactions
- **Professional**: Polished animations and visual design

### **Technical Excellence**

- **Performance**: Efficient DOM manipulation and event handling
- **Reliability**: Robust error handling and state management
- **Compatibility**: Works across different ChatGPT interface updates
- **Maintainability**: Clean, well-documented TypeScript codebase

## 🔒 **Privacy & Security**

### **How Does the Extension Capture the Audio? (No Extra Permissions)**

The extension holds **no API permissions at all** — only host access to `chatgpt.com`. Audio is captured entirely inside the ChatGPT tab: a small script observes the request ChatGPT's own page makes to `https://chatgpt.com/backend-api/synthesize` (its read-aloud audio), buffers that audio locally, and plays it through the extension's player. ChatGPT's own playback is replaced with a fraction of a second of silence so you never hear two copies at once.

**What it does NOT do:**

- ❌ **Does not store or send your conversations** — the audio of recent clips stays in the tab's memory (up to 48 MB) for replay and download, until you close or reload the tab; for seek by text it reads the text of the reply being played, in memory only
- ❌ **Does not access authentication tokens or login data**
- ❌ **Does not modify or intercept any other ChatGPT requests** (only requests whose path is exactly `/backend-api/synthesize`, and only when they return audio)
- ❌ **Does not send any data to external servers**
- ❌ **Does not track or monitor your browsing**

### **Security Guarantees**

- **No Data Collection**: Extension doesn't collect any personal data; it stores only five small, non-personal items — the player's on-screen position, the rating prompt's play counter, your speed/volume/mute/Autoplay/Follow along settings, whether the one-time Follow along tip has been shown, and (while Autoplay is on) the wording of ChatGPT's own Read aloud button so Autoplay can find it on a new reply — all in chatgpt.com's site storage in your browser (never leaves your browser)
- **Local Processing**: All audio capture and control happens locally in your browser tab
- **Minimal Permissions**: No `webRequest`, no `storage`, no `tabs` — only chatgpt.com host access. The background worker only forwards keyboard shortcuts and reports which keys are assigned
- **Open Source**: Code is fully auditable - you can verify exactly what it does
- **No External Communication**: Extension never sends data outside your browser

### **Why Does This Extension Need Host Permission for ChatGPT.com?**

This extension requests host permission for `https://chatgpt.com/*` to enable its core functionality of enhancing ChatGPT's read-aloud feature.

**Here's exactly what it does:**

- **Injects the custom audio player** into ChatGPT pages to provide enhanced controls
- **Monitors for read-aloud button clicks** to know when to activate the player
- **Accesses ChatGPT's audio elements** to provide seamless playback control
- **Manages ChatGPT's native stop button** to prevent conflicts during custom playback

**What it does NOT do:**

- ❌ **Does not store, collect or send your ChatGPT conversations** (it reads only the reply being played, in memory, for seek by text)
- ❌ **Does not modify your messages or ChatGPT's responses**
- ❌ **Does not access authentication tokens or account information**
- ❌ **Does not work on any other websites**
- ❌ **Does not send any data to external servers**

**Why is this permission necessary?**

Chrome extensions require explicit host permissions to:

- Inject content scripts into web pages
- Access DOM elements (like audio players and buttons)
- Modify page appearance (showing the floating player)
- Listen for user interactions on specific websites

Without this permission, the extension couldn't run on ChatGPT at all.

**Scope Limitation:**
The permission is strictly limited to `chatgpt.com` - the extension has no access to any other websites you visit.

## 🐛 **Troubleshooting**

### Common Issues

**Player doesn't appear**:

- Refresh the ChatGPT page
- Check that the extension is enabled in Chrome
- Ensure you're on `chatgpt.com`

**Audio doesn't play**:

- Check your browser's audio permissions
- Ensure ChatGPT's audio would normally work
- Try refreshing and clicking read-aloud again

**Controls are disabled**:

- They are greyed out only until the first audio arrives; after that they work while the rest loads
- If nothing arrives, the player says so — see the next section

**Shortcuts don't work**:

- Open **Shortcuts** in the player: a key marked "Not set" was taken by another extension — press **Change shortcuts** and pick your own
- "Reload this page to use shortcuts" means the extension was updated while the tab was open: reload the tab
- Media keys go to whichever app or tab played sound last

### Audio freezes or cuts out

The audio comes from ChatGPT's own read-aloud request; the extension plays it and never repeats that request itself. When it goes wrong the player says what happened:

| Message | What it means | What to do |
| --- | --- | --- |
| Buffering… | Playback caught up with the download and is waiting for more audio | Usually nothing: it continues by itself |
| Still waiting for ChatGPT… | ChatGPT hasn't answered the request yet | Wait, or close the player and try later |
| The audio stopped arriving. | The download started, then nothing more came for a while | **Try again** |
| The rest of the audio didn't load. | The download broke partway; what had arrived was played to its end | **Try again** |
| Couldn't load the audio. | The request failed before any audio arrived | **Try again** |
| You're offline. | Your device has no connection | Reconnect, then **Try again** |
| ChatGPT is limiting requests right now. | ChatGPT refused the request (too many in a short time) | Wait a moment, then **Try again** |
| This clip couldn't be played. / This clip is no longer in memory. | The saved clip can't be played any more | Reload the page, then Read aloud |
| Couldn't start the next reply. Autoplay stopped. | Autoplay pressed the next reply's Read aloud and nothing started | Press Read aloud on that reply |

**Try again** presses ChatGPT's own Read aloud button for the same reply — the same as doing it by hand. If ChatGPT has taken that button off the page (it does in long chats), the player scrolls to it first. When that can't work, for example in a background tab, the message says "Try Read aloud again", and you can scroll to the reply and press it.

**It picks up near where it stopped** — when a read-aloud failed or stalled partway, the next one for the same reply (Try again, or pressing Read aloud on it yourself) starts a few seconds before the point you had reached, at the start of a sentence or phrase when one is known. Until the new download gets there the player shows "Buffering…" and plays nothing from the beginning. To hear it from the start instead, press <kbd>Home</kbd> on the progress bar, or close the player and press Read aloud again; the −10 s button steps back as usual. The place is kept only in the tab's memory, and is forgotten when the clip finishes, when you close the player, start another reply or switch chats. If the new audio turns out shorter than that point, it plays from its start.

**Reporting it** — please [open an issue](https://github.com/YossiSaadi/chatgpt-readaloud-with-controls-chrome-extension/issues) with:

- your browser and its version (for example Chrome 143 on Windows 11, or Quetta on Android 15), and the extension's version
- the exact message the player showed
- the details line: press **Copy details** under the message and paste it, for example `read-aloud failed: stage=download status=200 cause=TypeError after=41.3s bytes=280000 v1.9.0 browser=Chrome/143`. The same line, without the browser, is in the page console (<kbd>F12</kbd> → Console), where a cancelled read-aloud prints `read-aloud cancelled:` too

That line holds only fixed words and numbers — the stage, the HTTP status, the cause, seconds, bytes, the version, and the browser's name and version. It contains no chat content: no text, titles, ids or addresses. Copy details puts it on your clipboard and nowhere else.

## 📝 **Changelog**

### v1.12.0 (Latest)

- **A failure keeps its place**: when a read-aloud fails and Try again can fix it, the message, Try again and your place stay. With Autoplay on, a new reply waits behind it, and is read after the retried reply (or when Try again starts nothing). Closing the player drops it.
- The play/pause shortcut presses Try again while such a message is on show, for listening without looking at the screen.
- **Try again in long replies**: ChatGPT keeps a reply's buttons in the page only near the view, so Try again was often missing in a long reply. It is now offered there too, and scrolls to the button first. This needs the ChatGPT tab to be visible.
- Autoplay with several tabs: pausing one tab no longer makes a reply waiting in another start by itself. A reply you ask for after pausing is still read. A tab whose audio stopped arriving no longer holds the others up.
- Autoplay in a background tab no longer risks reading past a long reply whose buttons ChatGPT has not drawn: it waits, and goes on when you come back to the tab.
- Autoplay reads all the replies that finished while it was waiting, oldest first, instead of only the newest, and doesn't repeat one you have read yourself.
- Pressing Read aloud yourself while a broken download is still playing out picks up near where you are, not at 0:00.
- An error left on the player goes away when the clip plays again, and a clip closed while loading keeps exact times when replayed.

### v1.11.0

- **Skip length**: choose 5, 10, 15 or 30 seconds in the speed menu. The buttons, shortcuts, arrow keys and media skip keys all use it, and it is remembered. It stays at 10 seconds unless you change it.
- **Previous / Next reply**: two new buttons start the reply before or after the one being read. They press ChatGPT's own Read aloud button; the extension still sends nothing itself. They work while a reply is still loading, too, and scroll to a reply that ChatGPT has taken off the page.
- Optional shortcuts for Previous / Next reply, with no key set to begin with. Every existing shortcut and media key works as before.
- Autoplay no longer stops before a long reply. ChatGPT now keeps only what is near the screen in the page, so the player scrolls to the next reply to find its Read aloud button. This needs the ChatGPT tab to be visible.
- The total time shows –:–– instead of "Calculating…" while it is not known, so the buttons stay in place as each clip loads.
- The player moves to its two-line layout a little earlier in narrow windows, to make room for the new buttons.

### v1.10.0

- A download that breaks partway no longer cuts the sound off: what already arrived plays to its end, then the player says the rest didn't load.
- The player says "Buffering…" when playback runs out of audio, says so when the audio has stopped arriving, and says "Still waiting for ChatGPT…" when a request has had no answer for a while. A request with no answer for a minute no longer holds up Autoplay.
- An empty or unplayable response is no longer kept and replayed as silence.
- Separate messages for being offline and for ChatGPT limiting requests.
- Development: a real-Chrome playback test (`pnpm lane:playback`) now runs on every change, covering dropped and stalled downloads, blocked autoplay, replay, skips and a hidden tab.
- Diagnostics: every failed or cancelled read-aloud prints one line in the page console (stage, HTTP status, cause, seconds, bytes, version — no ids, URLs or text). Nothing is sent anywhere, and the extension still never repeats ChatGPT's audio request itself.
- **Try again**: when the audio fails to load or stops arriving, the message has a Try again button. It presses ChatGPT's own Read aloud button for the same reply; the extension still sends nothing itself. It is offered only while that button is on the page.
- **Shortcuts you can see**: each button's tooltip shows the key assigned to it, and a new Shortcuts list in the player shows every key (or "Not set"), media keys and the sentence click, with a Change shortcuts button that opens the browser's shortcut settings. Every existing shortcut works as before.
- <kbd>←</kbd> / <kbd>→</kbd> skip 10 seconds while focus is inside the player.
- After an extension update, an already open tab now says "Reload this page to use shortcuts" instead of the shortcuts silently doing nothing.
- README: a troubleshooting section for audio that freezes or cuts out, and what to include in a report.
- Very long replies (about 14 minutes or more) play properly: the position no longer jumps and Follow along no longer turns off when the browser's audio buffer fills up, seeking back to an earlier part no longer hangs, and replaying a long reply keeps an exact timeline too.
- Autoplay: a new reply that finishes just as a clip ends, or while a clip is failing to load, is no longer lost or read much later. It is read at that ending; Close, ChatGPT's Stop, switching chats or turning Autoplay off still cancel it.
- Autoplay: two ChatGPT tabs no longer read aloud at the same time. While one tab is playing (also a clip you started yourself), a new reply in another tab waits and is read when that audio ends. A reply you click yourself always plays at once.
- Autoplay: a start that fails no longer sets off a series of further clicks, and a clip that failed no longer holds back the next new reply. Closing the player cancels a start that is still opening ChatGPT's "More actions" menu.
- Clicking Read aloud on another reply just as a download completes no longer gets swallowed or replaced by the wrong clip.
- **Picks up where it stopped**: after a read-aloud fails or stalls partway, the next one for the same reply (Try again, or Read aloud pressed by hand) starts a few seconds before where you were instead of at 0:00. <kbd>Home</kbd>, or Close and Read aloud again, starts over; −10 s steps back as usual. The place is kept in the tab's memory only; a clip that did not fail always starts at the beginning.
- **Copy details**: an error now has a small Copy details action that copies the diagnostics line (fixed words and numbers, plus the browser's name and version) for a report.
- Autoplay: ChatGPT now keeps recently opened chats in the page, hidden. Autoplay no longer goes on to read replies of such a chat, and still notices new replies after you switch chats.
- Saved volume, mute and speed apply from the very first sound of a clip.
- A Read aloud pressed while the page is still loading no longer plays without the player.
- An internal playback error no longer shows up in ChatGPT as a failed request; the clip plays from the completed download.
- A clip that broke off partway shows its real length instead of "Calculating…", and no longer offers a download that will never be ready.
- <kbd>Home</kbd>, <kbd>←</kbd>, <kbd>↓</kbd> and <kbd>Page Down</kbd> on the progress bar work while a clip is still downloading.
- Diagnostics: one console line when a finished clip is far shorter than its reply's text (the text itself is never printed).

### v1.9.0

- **Back to reading shortcut** — <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>H</kbd> (<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>H</kbd> on Mac) scrolls back to the sentence being read. Needs Follow along.
- "Back to reading" now works in long chats: it stays available when ChatGPT has removed the reply from the page, and lands on the sentence even when the page shifts on the way there.

### v1.8.0

- **Follow along while streaming** — Follow along now works while the audio is still downloading: the sentence being read is highlighted, the page auto-scrolls to keep it in view, Alt+click (Option+click on Mac) a sentence to play from there, and step by sentence — all before the whole clip has arrived.
- Autoplay also reads brand-new replies when ChatGPT finishes writing them, in page order (the next reply first), so a reply you just prompted starts on its own.
- Works with ChatGPT's new reply layout.
- +10 seconds now works while the clip is still downloading.
- Sentence splitting handles titles like Dr. and Mr. without breaking the sentence there.
- Contrast and keyboard polish.

### v1.7.0

- Follow along now scrolls the page to keep the sentence being read in view. Scroll yourself and following pauses; a "Back to reading" chip appears in the player to jump back to the spoken sentence.
- Step by sentence: the media Previous/Next keys (⏮/⏭) and <kbd>Shift</kbd>+<kbd>←</kbd>/<kbd>→</kbd> on the progress bar move to the previous/next sentence when Follow along is available for the reply, and skip ±10 seconds otherwise.
- The Follow along toggle now shows when it isn't available for a reply — while the clip is still loading, or on replies read too differently from their text (code, tables, math, mostly numbers or links, or very long replays) — instead of looking on when it does nothing.
- Follow along keeps up after you switch chats and come back: the highlight and seek-by-text return once the reply is on screen again.
- The player fits narrow windows and 200% zoom — the pill shrinks and wraps, and a player you dragged can no longer open off-screen after the window shrinks.
- Keyboard and screen-reader improvements: the mini player unfolds when you Tab into it, focus returns to where you were after the player closes or a clip ends, and the player is readable in high-contrast (forced-colors) mode.
- Clearer errors: a clip that fails to decode now shows an error (and recovers on the download-complete clip) instead of staying on "Calculating…".
- Switching chats while a clip is still downloading is told apart from ChatGPT's own Stop more reliably, so the audio keeps playing when you only changed conversations.
- A fresh new extension icon.
- Smaller download: the README preview image is no longer shipped inside the extension package.

### v1.6.0

- Audio keeps playing when you switch chats while a clip is still downloading (ChatGPT's own Stop still stops it).
- Seek by text: Alt+click (Option+click on Mac) a sentence in the reply being read to play from there, and follow along as the current sentence is highlighted. While Alt/Option is held, the sentence under the pointer is previewed. Off for replies with code, tables or math, where the spoken words differ too much from the text. A Follow along toggle in the player (on by default) turns it all off.
- Smarter skipping: −10 / +10 land at the start of a phrase (found from the pauses in the audio) instead of mid-word.
- Audio starts right away: playback begins as the audio arrives, instead of after the whole clip has downloaded (seeking and download unlock once it has).
- Autoplay switch in the player: the next reply plays when a clip ends.
- A new sleek player: a slim pill with a progress ring around play. Left alone for 1.5 seconds it folds to a mini player (play, time, Autoplay, close) and grows back on hover or keyboard focus. Drag it by its background.
- The player closes by itself when a clip ends, hides fully from keyboard and screen readers when closed, and never moves your focus during Autoplay.
- Play/pause pressed while a clip loads now pauses it when it arrives.
- Settings can't be reset by accident (only the setting you change is saved).
- Autoplay only follows ChatGPT's own Read aloud (never a Copy or feedback button), works if Read aloud moves into the "More actions" menu, survives ChatGPT re-drawing the page, and says so if the next reply can't start.
- Replay works when Read aloud is a menu item too.
- A shortcut can no longer act in two ChatGPT tabs at once.
- The player's styles can no longer touch ChatGPT's own buttons; progress and controls stay left-to-right in Hebrew, Arabic and Persian; the speed menu opens upward near the bottom of the window; the player closes with Escape; better contrast on the light theme.
- Diagnostics: warnings in the page console when ChatGPT changes something the extension relies on; verbose logs with `localStorage['chatgpt-read-aloud-controls:debug'] = '1'`.
- **Autoplay**: turn on the Autoplay switch in the player and, when a reply finishes, the next reply starts by itself — a long chat plays like an audiobook. Off by default; your choice is remembered.
- Speed and volume (and mute) are remembered for the next clip.
- Faster speeds: 2.5x and 3x.
- Read aloud on a message whose audio was dropped from memory (after about 48 MB of clips) now says to reload the page, instead of silently playing nothing.
- The player is in your browser's language: every label, tooltip and screen-reader text is translated into all 52 store languages.
- Accessibility: the speed menu opens by click, tap or keyboard (arrow keys, Enter, Escape); the progress bar responds to arrow keys, Page Up/Down, Home and End and tells screen readers the current time; the time no longer chatters to screen readers.
- Better contrast for the time and icons on ChatGPT's light theme.
- Drag the player by touch.
- The player no longer takes focus from the message box when it opens.
- Reduced-motion setting is respected; the speed menu lines up correctly in right-to-left languages.

### v1.4.0

- Keyboard shortcuts (on Mac, Ctrl instead of Alt): rewind 10s <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>J</kbd>, play/pause <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>K</kbd>, forward 10s <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>L</kbd>. They work from any tab, and from any app when set to Global.
- While a clip loads, the player shows a tip with your actual shortcut keys (or the media keys), drawn as keycaps.
- Media keys and headset buttons control the player (⏮/⏭ skip 10 seconds).
- Privacy: the system's Now Playing shows "ChatGPT Read Aloud" instead of your conversation's title.
- Reliability: closing the player while a clip is loading now cancels it; long clips no longer show a false "timed out" error; ChatGPT's own Stop closes the player quietly; when read-alouds start close together, the latest one always plays.
- Audio keeps playing when you switch conversations.
- Replay keeps recent clips by memory size (48 MB) instead of a 20-clip limit.
- After updating, reload ChatGPT tabs that were already open so the shortcuts reach them.

### v1.3.0

- Store name and description in 52 languages; a one-time, dismissible rating prompt.

### v1.2.0

- Fix Read Aloud doing nothing when replaying a message after closing the player (previously needed a page refresh). Works in every ChatGPT language.
- Add a download button to save the audio as `.aac`, with a hint while it loads.
- Make the player readable on ChatGPT's light theme (dark-tinted glass).
- Prevent a late download from playing over a newer clip.
- Remove the inline "Listen" button: ChatGPT's own Read Aloud is one click again.

### v1.1.1

- Fix Read Aloud downloads failing when native playback finishes before the audio stream is fully buffered.
- Distinguish initial request failures from interrupted audio downloads.
- Keep the existing extension ID when loading a local development build.

### v1.1.0

- ✨ Enhanced user interface and improved controls
- ⚡ Smart control management (duration-dependent enabling)
- 🎨 Enhanced UI with better animations and feedback
- 🔄 Complete state reset between audio sessions
- 📱 Improved responsive design

### v1.0.0

- 🎵 Initial release with basic audio player
- ⏯️ Play/pause, seek, and volume controls
- 🎯 ChatGPT integration and button management

## 🤝 **Contributing**

We welcome contributions!

### Development Setup

1. Fork the repository
2. Create a feature branch: `git checkout -b feature/amazing-feature`
3. Make your changes and test thoroughly
4. Commit with descriptive messages
5. Push to your branch and create a Pull Request

### Releasing

1. Bump `version` in both `manifest.json` and `package.json` (a test checks they match).
2. Update the changelog here, "What's New" in `chrome-web-store-summary.md`, and the version in `privacy.md`.
3. `pnpm test && pnpm type-check && pnpm lint && pnpm build && pnpm lane && pnpm lane:playback` (the lanes need Google Chrome; see "Real-Chrome lanes" above), then `pnpm build:zip` (strips the dev `key` from the manifest).
4. After a smoke test in a fresh ChatGPT tab (Read aloud, replay, shortcuts, Autoplay, Autoplay reading a brand-new reply you just prompted, download, the streaming Follow along highlight while a clip is still downloading, auto-scroll with the "Back to reading" chip, the Follow along unavailable/loading states, sentence stepping with ⏮/⏭ and Shift+←/→, a narrow window / 200% zoom, and Tab-to-unfold the mini player), upload the zip to the Chrome Web Store and Edge Add-ons.
5. Tag the release commit: `git tag vX.Y.Z && git push origin vX.Y.Z`.

If ChatGPT changes its page, the extension warns in the page console (`[ChatGPT Read Aloud Controls] …`). For verbose logs run `localStorage['chatgpt-read-aloud-controls:debug'] = '1'` in the console and reload. Follow along while a clip is still downloading is on by default; to turn it off (restoring the pre-1.8.0 behaviour) set `localStorage['chatgpt-read-aloud-controls:streamFollow'] = '0'` and reload.

### Code Standards

- **TypeScript**: Strict typing required
- **ESLint**: Follow the configured rules
- **Formatting**: Follow the existing style (`.prettierrc`)

## 📄 **License**

MIT License - see [LICENSE](LICENSE) file for details.

## 🙏 **Acknowledgments**

- **ChatGPT Team**: For providing the read-aloud API that makes this possible

- **Chrome Extensions Team**: For the powerful extension APIs

## 📞 **Support**

- **Issues**: [GitHub Issues](https://github.com/YossiSaadi/chatgpt-readaloud-with-controls-chrome-extension/issues)
- **Feature Requests**: Use GitHub Issues with the "enhancement" label
- **Questions**: Start a GitHub Discussion
