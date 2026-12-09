# Privacy Policy for ChatGPT Read Aloud with Controls

Last updated: 2026-12-09 (v1.8.0)

## Overview

ChatGPT Read Aloud with Controls is an independent browser extension, not affiliated with or endorsed by OpenAI. It enhances ChatGPT's read-aloud feature with professional audio controls. This extension is committed to protecting user privacy and does not collect, store, or transmit any personal information.

## Data Collection

This extension:

- Does not collect any user data
- Does not transmit any information anywhere — the only network requests it makes are to chatgpt.com: ChatGPT's own read-aloud audio, and, when ChatGPT's Read aloud button is missing (see below), the same read-aloud requests its own button would make. It never contacts any other server
- Sets or reads no cookies of its own, and uses no tracking mechanisms
- Only processes ChatGPT's read-aloud audio and, while Follow along is on (the default), the text of the reply being read aloud and where that text sits on the page — to highlight the sentence being read, scroll the page to keep it in view, and let you Alt+click a sentence to play from there. To make Follow along work while the audio is still downloading, it also analyses that reply's text and audio locally as they stream in — measuring the pauses between sentences to line the text up with the audio. This happens in your browser only; the text, its layout and the audio are never stored or sent
- If you turn on Autoplay (off by default), it clicks ChatGPT's own Read aloud button on the next reply when a clip ends, so ChatGPT fetches that reply's audio exactly as if you had clicked it; it stops when there is no next reply. While Autoplay is on it also watches the page for a brand-new reply you've just prompted and, once ChatGPT finishes generating it, clicks that reply's own Read aloud button in the same way. To tell a finished new reply apart it uses the replies' message identifiers, held only in the tab's memory and never stored
- If ChatGPT's own Read aloud button is missing from a reply (ChatGPT has removed it from the web for stretches), the extension adds a backup Read aloud button to that reply. When you click it — or when Autoplay uses it — the extension's in-page script makes the same read-aloud request ChatGPT's own button would: a request to chatgpt.com for that reply's audio (`GET /backend-api/synthesize`), together with reading your session (`GET /api/auth/session`) and your chosen voice (`GET /backend-api/settings/user`). These requests are made by the extension's in-page script, go only to chatgpt.com, and nothing is sent anywhere else. The extension's in-page script reads your session token from chatgpt.com and keeps it only in that tab's memory until the tab is closed or reloaded; it is never stored, logged, or handed to any other part of the extension or any other site
- Stores six small pieces of non-personal data in chatgpt.com's site storage (`localStorage`) in your browser, none of which ever leaves your browser:
  - the audio player's on-screen position (numeric values only), so the player stays where you placed it (`chatgpt-read-aloud-controls:geometry`)
  - a count of how many clips you've played and whether you've answered the "rate this extension" prompt, so the prompt appears once and never again after you rate or dismiss it (`chatgpt-read-aloud-controls:rating`)
  - your chosen playback speed, volume, mute, Autoplay and Follow along settings, so the next clip plays the way you left it (`chatgpt-read-aloud-controls:prefs`)
  - whether the one-time Follow along tip has been shown, so it appears only once (`chatgpt-read-aloud-controls:coach`)
  - only while Autoplay is on: the wording of ChatGPT's own Read aloud button (and its menu item) as you last clicked it — interface text such as "Read aloud", never your conversation — so Autoplay can find that button on a brand-new reply, in whatever language ChatGPT is in. It is removed when you turn Autoplay off (`chatgpt-read-aloud-controls:readaloud`)
  - the wording of ChatGPT's own Read aloud button in the reply toolbar — interface text such as "Read aloud", never your conversation — so the backup appears at once if that button disappears (and so a button in a language we don't ship is recognised rather than duplicated), instead of waiting to confirm the outage (`chatgpt-read-aloud-controls:nativeToolbar`)

## Data Usage

The extension only processes the audio ChatGPT already generates for Read aloud — and, for seek by text and Follow along, the text of the reply being read and its on-screen position, to match its sentences to the audio and scroll the page to the sentence being read — to provide enhanced playback controls. This processing:

- Occurs entirely within your browser
- Is temporary: the most recent clips (up to 48 MB in total) are kept in the tab's memory so you can replay or download them, and are discarded when you close or reload the tab
- Is never transmitted anywhere
- Is never written to disk (except when you choose to download a clip yourself)

## Permissions

This extension requires a single permission:

- Host access to `https://chatgpt.com/*`: Required to run on ChatGPT pages, detect the read-aloud audio, and show the player controls

There are no other permissions — no browsing-history access, no access to any other website. The audio is captured by observing the request ChatGPT's own page makes for its read-aloud feature, entirely inside the ChatGPT tab. When ChatGPT's own Read aloud button is missing, that same read-aloud request is made from inside the ChatGPT page by the extension's script, using your existing session, and still only to chatgpt.com.

### Keyboard shortcuts and media keys

The extension includes a small background script. It starts briefly when the extension is installed or updated, and otherwise does work only when you press one of its keyboard shortcuts, or when the player asks which keys you've assigned so it can show them as tips in the player. It looks for your open chatgpt.com tabs and tells the one with the audio to rewind, play/pause or skip forward. To pick the right tab it uses only whether each tab is playing sound and when it was last used; it reads nothing from the pages, stores nothing, and sends nothing anywhere.

While a clip plays, your system's media controls (media keys, headset buttons, macOS Now Playing, the Windows media overlay) show the generic title "ChatGPT Read Aloud" — never your conversation's title or text.

## Changes to This Policy

Any changes to this privacy policy will be committed to this file and versioned in this GitHub repository.

## Contact

If you have any questions about this Privacy Policy, please contact me at: <yossisaadi@gmail.com>
