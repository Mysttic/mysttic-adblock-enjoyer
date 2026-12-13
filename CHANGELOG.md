# Changelog

Everything worth knowing about each release of Mysttic Blocker Helper. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the
numbering follows [semantic versioning](https://semver.org/spec/v2.0.0.html).

The release number lives in [VERSION.md](VERSION.md) and is what triggers a
release: the workflow starts only when that file was among the changes merged
into `main`.

## [Unreleased]

### Changed

- Releases sign in to the Chrome Web Store without a key, through Workload
  Identity Federation from GitHub Actions.

## [1.2.0] - 2026-12-13

The first version in the Chrome Web Store, under a new name, and the YouTube
wait is gone too.

### Added

- On YouTube, a video whose ads were blocked no longer starts with the wait that
  its stream orders, often ten seconds or more. The player is told to load the
  video again with parameters that carry no ad break, so it starts at once.
- That part does nothing while the player has ads to show at the start, and it
  pauses for ten minutes when a video that was loaded again is still held back.

### Changed

- Renamed to Mysttic Blocker Helper for the Chrome Web Store, so the name no
  longer carries the word "Adblock".

## [1.1.0] - 2026-11-24

The first release: the Ad-Shield wall is stopped before it starts, on any site
that uses the current Ad-Shield loader.

### Added

- Defuses the Ad-Shield loader (SDK 1.2.x) and its inline watchdog before the
  browser runs them, so the page is not blanked, the "Please allow ads on this
  site" dialog does not appear and nothing redirects to `error-report.com`.
- Acts only on that full pattern. Older Ad-Shield embeds are left untouched,
  because disabling half of one is what triggers the wall.
- No network rules, no background page and no data collection.
- English and Polish name and description.

[Unreleased]: https://github.com/Mysttic/mysttic-blocker-helper/compare/v1.2.0...HEAD
[1.2.0]: https://github.com/Mysttic/mysttic-blocker-helper/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/Mysttic/mysttic-blocker-helper/releases/tag/v1.1.0
