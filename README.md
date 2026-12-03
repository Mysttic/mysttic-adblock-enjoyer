# Mysttic Adblock Enjoyer

A Manifest V3 browser extension that takes away two things sites do to people who use an ad
blocker:

- the Ad-Shield anti-adblock wall: the "Please allow ads on this site" dialog that blanks the
  page and reloads it or redirects you to `report.error-report.com`,
- the wait in front of a YouTube video whose ads were blocked.

It is not an ad blocker. It blocks no ads and no requests. It only stops Ad-Shield and YouTube
from spoiling pages for people who use one.

## How it works

The extension is two content scripts. There are no network rules, no background page and no
data collection.

### Ad-Shield

A page that uses the Ad-Shield loader (SDK 1.2.x) ships two tags in `<head>`:

1. **The loader**, a `<script>` with packed `onload` and `onerror` attributes. Its code checks
   whether native browser APIs can still be read. Ad blockers commonly make `window.open`
   throw to stop popunders, which fails that check. The loader then wipes the page and shows
   the dialog. The attributes raise the same wall when the loader itself is blocked.
2. **A watchdog**, an inline script that raises the wall when the loader tag is missing.

[`extension/content.js`](extension/content.js) runs at `document_start` in the isolated world.
It recognises both tags by their code signature and switches them off before the browser
executes them. The loader tag stays in the DOM, inert, because the watchdog looks it up.

The script acts only on that exact pattern. Older Ad-Shield integrations work differently and
are left untouched, because disabling half of one is what triggers the wall.

### YouTube

YouTube plans the ads of a video on its servers. When a blocker has taken them out of the
player's data, the video stream still behaves as if they were playing: its first reply holds no
media, only an order to wait, often ten seconds or more. The player shows a spinner for that
long.

[`extension/youtube.js`](extension/youtube.js) runs at `document_start` in the page's own world
on `www.youtube.com`, because the player and its stream cannot be reached from the isolated
world. It reads the first reply of the stream. When that is such an order and the player has no
ads to show at the start, it tells the player to load the video again. That one request goes
out with the player parameters YouTube uses where no ad break is attached, so the stream starts
at once.

A blocker that retries on its own (uBlock Origin does) stays in charge of that: its retry is
sent with these parameters instead of the ones it would try first. When a video that was loaded
again is still held back or comes back unplayable, the script pauses for ten minutes and the
blocker carries on alone.

The script never acts while the player's data plans ads for the start of the video or an ad is
on screen, so on its own it removes no ads.

## Install for development

1. Open `chrome://extensions` (or `brave://extensions`).
2. Turn on Developer mode.
3. Choose "Load unpacked" and select the `extension/` folder.

## Commands

Everything runs on plain Node.js 20 or newer. There are no dependencies to install.

| Command | What it does |
| --- | --- |
| `npm run check` | Validates the manifest, locales, icons and scripts. |
| `npm run build` | Checks everything and writes `dist/mysttic-adblock-enjoyer-<version>.zip`. |
| `npm run e2e` | Release gate for the Ad-Shield part in a real browser, see [docs/RELEASING.md](docs/RELEASING.md). |
| `npm run e2e:youtube` | Release gate for the YouTube part in a real browser, see [docs/RELEASING.md](docs/RELEASING.md). |
| `npm run assets` | Renders the icons and store graphics from `store/src`. |
| `npm run release:check` | Checks that `VERSION.md`, its copies and `CHANGELOG.md` agree. |
| `node scripts/version.mjs bump patch` | Raises the version (`patch`, `minor` or `major`). |
| `node scripts/chrome-web-store.mjs status` | Shows what the Chrome Web Store holds. |

## Layout

| Path | Contents |
| --- | --- |
| `extension/` | The extension. This folder is what ships. |
| `scripts/` | Check, build, version and store upload. |
| `tools/` | Browser tests for both parts, asset renderer and Ad-Shield research helpers. |
| `store/` | Store listing texts, privacy answers and graphics. |
| `docs/` | The release process. |

## Releasing

The release number lives in [VERSION.md](VERSION.md) and the notes in
[CHANGELOG.md](CHANGELOG.md). A release starts when `VERSION.md` changes on `main`. See
[docs/RELEASING.md](docs/RELEASING.md).

## Privacy

See [PRIVACY.md](PRIVACY.md).
