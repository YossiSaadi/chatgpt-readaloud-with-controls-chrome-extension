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
- **Skip Controls**: -10/+10 second buttons for precise navigation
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
- **Read aloud missing? The extension brings it back**: when ChatGPT drops its own Read aloud button (it has, for stretches), the extension adds its own to each reply and plays it through the same player, using your existing ChatGPT session — only on chatgpt.com, nothing stored or sent elsewhere
- **Auto-Reset**: Completely resets player state when switching between different audio

### 🚀 **Smart Control Management**

- **Duration-Dependent Controls**: Skip buttons and speed controls are disabled until audio duration is available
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
- **Skip Backward / Forward (10)**: About 10 seconds, landing at the start of a phrase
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

- **Work from any tab**: shortcuts reach the ChatGPT tab that's playing, even while you're in another tab
- **Work from any app**: open `chrome://extensions/shortcuts` (Edge: `edge://extensions/shortcuts`) and set a shortcut's scope to **Global**. A Global shortcut is taken from every other app, so pick a combination you don't use elsewhere. Global shortcuts aren't available on ChromeOS
- **Change keys** on the same page. If a default key is already used by another extension, Chrome leaves it unassigned — pick your own there
- **Media keys**: ⏯ plays/pauses; ⏮/⏭ step to the previous/next sentence when Follow along is available for the reply, otherwise skip ±10 seconds (Shift+←/→ on the progress slider do the same) — on keyboards, headsets, macOS Now Playing and the Windows media overlay
- After updating, reload any ChatGPT tab that was already open

#### **Close Control**

- **X button**: Stops audio and closes player
- **Always available**: Even when other controls are disabled

### Smart Features

#### **Immediate Response**

- Player appears instantly when you click read-aloud
- Initially disabled (grayed out) while audio loads
- Smoothly enables when audio is ready

#### **Duration-Dependent Controls**

- Skip buttons and speed control remain disabled until audio duration is available
- Prevents errors with streaming or loading audio
- Visual feedback shows when controls become available

#### **State Reset**

- Each new read-aloud click completely resets the player
- No leftover data from previous audio sessions
- Consistent, predictable behavior

#### **Autoplay**

- Turn on the Autoplay switch in the player and it keeps reading: when a clip ends, the next reply on the page starts by itself
- It also reads brand-new replies — send a prompt and, once ChatGPT finishes generating the reply (including the very first reply of a new chat), the extension starts reading it automatically (a new reply that arrives while a clip is still playing simply waits its turn, so your current audio is never cut off)
- It reads a reply only when it actually saw ChatGPT generate it in the conversation you're in — so it never re-reads a reply that was already on the page, a reply that loads when you switch chats, or one you reach with the branch arrows
- Clicks ChatGPT's own Read aloud (or, when it's missing, the extension's backup button) — never a Copy or feedback button — and works if Read aloud is under the "More actions" menu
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
```

`pnpm build:zip` creates `chatgpt-readaloud-with-controls-chrome-extension-<version>.zip`
in the repository root, with `manifest.json` at the archive root. The ZIP's manifest has
the `key` field removed (the Web Store rejects it); `dist/` keeps it so an unpacked build
uses the store's extension ID. Keep the versions in
`package.json` and `manifest.json` in sync before building a release.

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
- Waits for the real audio download to finish before handing ChatGPT's own code a ~0.2s silent clip, so native playback cleanup cannot cut off that download
- Notifies the content script via `window.postMessage` (request started / completed / failed)
- Keeps recent clips per message, up to 48 MB in total (least recently used go first). ChatGPT replays a message from memory without a new request — and the copy it keeps is the silent clip — so when ChatGPT starts playback right after a click in a message we hold, with no request sent, the interceptor replays the real clip. Detection is by behavior, not button labels, so it works in every UI language
- **Backup Read aloud (1.8.0):** when ChatGPT's own Read aloud button is missing, the content script injects its own button and, on a click, posts `REQUEST_READ_ALOUD {messageId, conversationId}` to the interceptor (same-channel, id-validated, rate-limited). The interceptor then **originates** the request ChatGPT's own button would — a GET to the fixed `/backend-api/synthesize` path — through its own wrapped `fetch`, so the whole pipeline above runs unchanged. It reads the session token (`/api/auth/session`) and chosen voice (`/backend-api/settings/user`) for the request; the token is kept in the tab's memory only, never stored and never posted to the content script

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

The extension holds **no API permissions at all** — only host access to `chatgpt.com`. Audio is captured entirely inside the ChatGPT tab: a small script observes the request ChatGPT's own page makes to `https://chatgpt.com/backend-api/synthesize` (its read-aloud audio), buffers that audio locally, and plays it through the extension's player. ChatGPT's own playback is replaced with a fraction of a second of silence so you never hear two copies at once. When ChatGPT's own Read aloud button is missing, the same in-page script can **originate** that request itself — the identical `/backend-api/synthesize` request ChatGPT's own button makes, using your existing signed-in session, only to `chatgpt.com`.

**What it does NOT do:**

- ❌ **Does not store or send your conversations** — the audio of recent clips stays in the tab's memory (up to 48 MB) for replay and download, until you close or reload the tab; for seek by text it reads the text of the reply being played, in memory only
- ❌ **Does not store, log, or transmit your session token** — when ChatGPT's own Read aloud is missing, the in-page script reads your ChatGPT session token to make the same read-aloud request ChatGPT would; it never sends it anywhere but `chatgpt.com`, the token is used in the tab's memory only, and it is never stored, logged, or handed to any other part of the extension or any other site
- ❌ **Does not modify or intercept any other ChatGPT requests** (only requests whose path is exactly `/backend-api/synthesize`, plus — for the backup button — same-origin reads of your session (`/api/auth/session`) and chosen voice (`/backend-api/settings/user`))
- ❌ **Does not send any data to external servers**
- ❌ **Does not track or monitor your browsing**

### **Security Guarantees**

- **No Data Collection**: Extension doesn't collect any personal data; it stores only six small, non-personal items — the player's on-screen position, the rating prompt's play counter, your speed/volume/mute/Autoplay/Follow along settings, whether the one-time Follow along tip has been shown, (while Autoplay is on) the wording of ChatGPT's own Read aloud button so Autoplay can find it on a new reply, and the wording of ChatGPT's own Read aloud toolbar button so the backup can appear at once if that button disappears — all in chatgpt.com's site storage in your browser (never leaves your browser)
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
- ❌ **Does not store, log, or transmit your session token** (when ChatGPT's own Read aloud is missing it reads the token only to make ChatGPT's own read-aloud request, in the tab's memory only; it never sends it anywhere but `chatgpt.com`)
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

- Wait for audio to finish loading (duration will show)
- Some audio streams take longer to provide duration
- Try a different ChatGPT response

## 📝 **Changelog**

### v1.8.0 (Latest)

- **Read aloud missing? The extension brings it back** — when ChatGPT's own Read aloud button disappears (as it did on Dec 8, 2026), a Read aloud button appears on each reply, in your chosen voice.
- Follow along now works while the audio is still downloading: the sentence being read is highlighted, the page auto-scrolls to keep it in view, Alt+click (Option+click on Mac) a sentence to play from there, and step by sentence — all before the whole clip has arrived.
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
3. `pnpm test && pnpm type-check && pnpm lint && pnpm lane` (the lane needs Google Chrome; it checks the while-streaming pause analysis against a real AAC decode), then `pnpm build:zip` (strips the dev `key` from the manifest).
4. After a smoke test in a fresh ChatGPT tab (Read aloud, replay, shortcuts, Autoplay, Autoplay reading a brand-new reply you just prompted, download, the streaming Follow along highlight while a clip is still downloading, auto-scroll with the "Back to reading" chip, the Follow along unavailable/loading states, sentence stepping with ⏮/⏭ and Shift+←/→, a narrow window / 200% zoom, Tab-to-unfold the mini player, and the backup Read aloud button — force it with `localStorage['chatgpt-read-aloud-controls:force-backup'] = '1'` and reload, and confirm it also appears on a simulated outage when ChatGPT's own Read aloud button is absent), upload the zip to the Chrome Web Store and Edge Add-ons.
5. Tag the release commit: `git tag vX.Y.Z && git push origin vX.Y.Z`.

If ChatGPT changes its page, the extension warns in the page console (`[ChatGPT Read Aloud Controls] …`). For verbose logs run `localStorage['chatgpt-read-aloud-controls:debug'] = '1'` in the console and reload. Follow along while a clip is still downloading is on by default; to turn it off (restoring the pre-1.8.0 behaviour) set `localStorage['chatgpt-read-aloud-controls:streamFollow'] = '0'` and reload. To verify the backup Read aloud button without waiting for a real outage, set `localStorage['chatgpt-read-aloud-controls:force-backup'] = '1'` and reload.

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
