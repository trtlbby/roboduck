# Changelog

All notable changes to Robo Duck are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-07-30

First public release. Windows 10 and 11, 64-bit.

### Added
- Tray duck: left-click the tray icon to summon it, click again to dismiss.
- Voice reactions driven by a local volume threshold — idle, listening,
  and a thoughtful "hmm" after five seconds of quiet.
- Feed gesture: Ctrl + right-click drops a bug onto the duck's bill.
- A wave-and-greet animation on every summon, plus a one-time hint about
  the feed gesture.
- **Microphone consent card.** On first summon the duck asks before it
  opens the microphone, and remembers the answer. Declining leaves the
  duck present but not listening; click it to be asked again.
- Specific microphone failure messages — "Windows is blocking me" and
  "I can't find a microphone" are no longer the same message — with a
  button that opens the Windows microphone privacy settings directly.
- Single-instance guard: a second launch summons the existing duck
  instead of adding a second tray icon.
- Per-user NSIS installer that needs no administrator rights.

### Notes
- The microphone is opened only while the duck is on screen and released
  the moment it is dismissed. Nothing is recorded, transcribed, stored, or
  sent anywhere — the app makes no network requests at all.
- Installers for this release are unsigned. See the README for what
  SmartScreen will show you and how to verify the download's checksum.

[0.1.0]: https://github.com/trtlbby/roboduck/releases/tag/v0.1.0
