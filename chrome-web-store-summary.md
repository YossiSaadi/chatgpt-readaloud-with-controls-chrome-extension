# Chrome Web Store Summary

## What's New in 1.12.0

- When a reply fails to load, its message and Try again stay on screen. With Autoplay on, a new reply now waits instead of taking over.
- The play/pause shortcut works as Try again after a failure, so you can carry on without looking at the screen.
- Try again also works in long replies, where it was often missing.
- Pausing one ChatGPT tab no longer makes another tab start reading.
- Autoplay in a background tab no longer risks skipping a long reply: it waits, and carries on when you return to the tab.
- After updating, reload any open ChatGPT tabs.

## What's New in 1.11.0

- Choose how far skip moves: 5, 10, 15 or 30 seconds, in the speed menu. It stays at 10 unless you change it.
- New Previous reply and Next reply buttons.
- Autoplay no longer stops before a long reply.
- Optional shortcuts for Previous and Next reply: set your own keys at chrome://extensions/shortcuts. All existing shortcuts work as before.
- After updating, reload any open ChatGPT tabs.

## What's New in 1.10.0

- When the connection drops, the audio that already arrived keeps playing, and the player tells you what happened.
- New Try again button: it restarts the same reply a few seconds before where it stopped, not from the beginning.
- "Buffering…" and "Still waiting for ChatGPT…" show when audio is on its way, instead of silence.
- Very long replies (about 14 minutes or more) play and seek properly.
- New Shortcuts list in the player shows every key and how to change it. All existing shortcuts work as before.
- Autoplay no longer misses a new reply that arrives just as another ends, and a new reply waits while another ChatGPT tab is playing.
- Copy details on an error makes it easy to report a problem. It contains no chat content.
- After updating, reload any open ChatGPT tabs.

## What's New in 1.9.0

- New shortcut: Alt+Shift+H (Ctrl+Shift+H on Mac) takes you back to the sentence being read, however far you've scrolled.
- The "Back to reading" button now works in long chats, where it used to disappear or miss the sentence.
- After updating, reload any open ChatGPT tabs.

## What's New in 1.8.0

- Follow along now works while the audio is still downloading — the sentence highlights and the page scrolls to follow before the whole clip has arrived.
- Autoplay also reads brand-new replies the moment ChatGPT finishes writing them.
- Works with ChatGPT's new reply layout.
- After updating, reload any open ChatGPT tabs.

## What's New in 1.7.0

- Follow along now scrolls the page to keep the sentence being read in view — scroll yourself and it pauses, and a "Back to reading" chip brings you back.
- Step by sentence with the media Previous/Next keys (⏮/⏭) or Shift+←/→ on the progress bar (they skip ±10s when Follow along isn't available for the reply).
- The Follow along toggle now shows when it can't work, and why, instead of looking on when it does nothing.
- A fresh new icon, a player that fits narrow windows and 200% zoom, and better keyboard, screen-reader and high-contrast support.
- After updating, reload any open ChatGPT tabs.

## What's New in 1.6.0

- Alt+click (Option+click on Mac) a sentence in the reply being read to play from there; hold Alt/Option to preview the sentence a click would play; the sentence being read is highlighted as you listen. (Once the clip has loaded; not for replies with code, tables, math, or mostly numbers and links. Turn it off with the Follow along toggle.)
- Skips land at the start of a phrase instead of mid-word (once the clip has fully loaded).
- Audio starts right away, while the rest is still downloading.
- A sleek new player: a slim pill that folds to a mini player when you're not using it, and grows back on hover.
- Autoplay: turn on the Autoplay switch in the player and the next reply plays when a clip ends (off by default).
- Speeds up to 3x, and your speed, volume and mute are remembered between clips.
- The player is in your browser's language (52 languages) and its controls all work from the keyboard.
- After updating, reload ChatGPT tabs that were already open.

## What's New in 1.4.0

- Keyboard shortcuts: rewind 10s, play/pause, forward 10s — from any tab, or from any app when set to Global at chrome://extensions/shortcuts.
- Media keys and headset buttons control the player.
- The player shows your shortcut keys as rotating tips, so you never have to look them up.
- Your system's Now Playing no longer shows your conversation's title.
- More reliable loading: closing the player while loading cancels the clip, no false time-outs, audio keeps playing when you switch chats.
- After updating, reload ChatGPT tabs that were already open.

## What's New in 1.2.0

- Read Aloud now works again on the same message after closing the player — no page refresh needed.
- New download button: save the audio as an .aac file.
- The player is now readable on ChatGPT's light theme.
- Removed the "Listen" button — ChatGPT's own Read Aloud is one click again.

## What's New in 1.1.1

- Fixed a Read Aloud issue that could show "TypeError: Failed to fetch" instead of playing audio.
- Improved error messages to distinguish connection failures from interrupted downloads.

## Short Description (132 characters max)

Pause, skip ±10s, seek, change speed (0.25–3x), adjust volume and download audio for ChatGPT Read Aloud. Free and private.

## Detailed Description (plain text — the store shows no Markdown)

Add real playback controls to ChatGPT's Read Aloud.

ChatGPT on the web only gives you Play and Stop for Read Aloud. This extension adds a floating player with the controls you'd expect from any audio app:

- Play and pause without losing your place
- Skip 5, 10, 15 or 30 seconds back or forward
- Jump to the previous or next reply
- Click-to-seek progress bar
- Playback speed from 0.25x to 3x, remembered between clips
- Volume and mute
- Autoplay: read the next reply when one ends, and new replies as they arrive (off by default)
- Download the audio as an .aac file
- Keyboard shortcuts that work from any tab: rewind 10s Alt+Shift+J, play/pause Alt+Shift+K, forward 10s Alt+Shift+L, back to the sentence being read Alt+Shift+H (Ctrl instead of Alt on Mac)
- Media keys and headset buttons control the player
- Instant replay of messages you've already played, no page refresh needed
- A sleek player that folds to a mini player when idle, and remembers where you put it
- Alt+click (Option+click on Mac) a sentence in the reply to play from there, with the current sentence highlighted and the page scrolling to follow it; step by sentence with the media keys or Shift+←/→ (prose and lists; not code, tables, math, or mostly numbers and links)
- In your browser's language (52 languages), on light and dark themes

How it works: open ChatGPT, click Read Aloud on any message, and the player appears. No setup.

Privacy first: nothing is collected by or sent to the developer; everything stays in your browser. No analytics, everything runs locally. The only permission is access to chatgpt.com. Open source on GitHub (MIT).

Not affiliated with or endorsed by OpenAI.

---

_Enhance your ChatGPT experience with professional audio controls._

## Tags/Keywords

ChatGPT, audio player, read aloud, speed control, skip controls, volume control, text to speech, floating player, audio controls

## Category

Productivity

## Screenshots Descriptions

1. **Real playback controls**: the full player — pause, ±10s, seek, speed, volume, download
2. **Follow along**: the sentence being read is highlighted; Alt/Option+click a sentence to play from there
3. **Any speed**: the speed menu, 0.25x to 3x
4. **Mini player**: folds into a compact pill while you read; hover to unfold
5. **Autoplay and shortcuts**: Autoplay plus Alt+Shift+J/K/L and media keys
