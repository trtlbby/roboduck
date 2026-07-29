# Robo Duck (MVP scaffold)

A silent listening companion for rubber duck debugging. Built with Tauri
(Rust backend + a plain HTML/CSS/JS frontend, no framework).

This is a working scaffold of the full state machine from the PRD. It
compiles and produces Windows installers, and the state machine has been
exercised end to end (boot, VAD active/hmm/idle timings, feed gesture,
farewell auto-hide, denied/retry paths). The one path still unverified on
real hardware is the WebView2 microphone permission prompt — see below.

## What's implemented (MVP / P0 from the PRD)
- Tray icon, click to summon (centered) / click to hide
- Idle → Active (VAD) → Hmm (5s silence) → Idle (+5s silence) state machine
- Feed gesture: Ctrl+right-click anywhere on the duck, any state
- Auto-hide 10s after feeding, with farewell line
- First-launch greeting + one-time feed hint (replays every app open, no
  persisted "seen it" flag — matches the PRD's "every fresh install" spec)
- Denied-mic state (teary-eyed), retry via clicking the duck or
  right-clicking the tray icon

## Not implemented yet (intentionally, per PRD)
- Per-state animation frames. `src/duck.png` is real art now (64x64
  pixel art), but it is a single static frame — the per-state motion is
  still CSS transforms on the wrapper. Drop in sprite frames keyed off
  `data-state` in `src/style.css` when they exist; the state machine
  does not need to change.
- Real audio (currently `console.log` placeholders in `src/duck.js` —
  swap in your own quack/hmm/farewell clips via `<audio>` or the Web
  Audio API)
- VAD sensitivity tuning (`VAD_VOLUME_THRESHOLD` in `src/duck.js` is a
  starting guess — needs tuning against a real mic)
- Draggable position memory across sessions (P1)

## Known gaps to close before shipping
- Feeding twice queues two independent auto-hide sequences
- The bundle identifier `com.roboduck.app` ends in `.app`, which Tauri
  warns against (collides with the macOS bundle extension)
- Installers are unsigned, so SmartScreen will warn on every install
- `Cargo.lock` and `package-lock.json` are gitignored; for a shipped app
  both are normally committed so builds are reproducible

## Prerequisites (Windows)
1. [Rust](https://www.rust-lang.org/tools/install) (stable toolchain)
2. [Node.js](https://nodejs.org/) 18+
3. Tauri's Windows prerequisites: Microsoft C++ Build Tools + WebView2
   (WebView2 runtime ships with Windows 11; on Windows 10 the installer
   will prompt you to grab it). See:
   https://tauri.app/start/prerequisites/

## Running it

```powershell
npm install
npm run dev
```

This launches the app in dev mode with hot reload. You should see a duck
tray icon appear — click it to summon the duck.

## Building an installer

```powershell
npm run build
```

Produces an `.msi` and NSIS `.exe` installer under
`src-tauri/target/release/bundle/`.

## Project layout

```
robo-duck/
├── package.json
├── src/                    # frontend (webview)
│   ├── index.html
│   ├── duck.png            # 64x64 pixel art, scaled 2x (keep it integer)
│   ├── style.css           # state-driven animation hooks (data-state)
│   └── duck.js             # state machine, VAD, feed gesture, mic lifecycle
└── src-tauri/               # Rust backend
    ├── Cargo.toml
    ├── tauri.conf.json      # window + bundle config
    ├── build.rs
    ├── capabilities/        # Tauri v2 ACL - permissions the webview gets
    ├── icons/               # placeholder icon (yellow circle) - replace
    └── src/main.rs          # tray icon + window show/hide/center logic
```

## Why the frontend uses `window.__TAURI__`

There is no bundler — `frontendDist` points straight at `src/`, so the
webview loads `duck.js` as-is. Bare module specifiers like
`@tauri-apps/api/window` cannot be resolved in that setup and cause the
whole module to fail to load, silently. `withGlobalTauri: true` in
`tauri.conf.json` exposes the same API on `window.__TAURI__` instead.

If you ever add a bundler (Vite et al.), switch back to real imports and
drop `withGlobalTauri`.

Anything the frontend calls across the IPC boundary also needs a matching
permission in `src-tauri/capabilities/default.json`, or Tauri v2 denies it
at runtime.

## Notes on mic permission (Windows)

Windows handles mic permission at the OS level for apps using WebView2.
The first `getUserMedia()` call in `duck.js` is expected to trigger the
native permission prompt automatically, with no extra code. If the user
denies it, `duck.js` catches the rejection and switches to the `denied`
state.

**WebView2's own prompt is not usable here**, so `src-tauri/src/main.rs`
grants the microphone explicitly via a `PermissionRequested` handler.
Two reasons:

1. The prompt renders *inside* the webview viewport, and the duck window
   is hidden at startup, undecorated and 220x220 — the user would never
   see it, let alone be able to click Allow.
2. WebView2 stores permission per origin. Dev runs from
   `http://127.0.0.1:1430` and the installed app from
   `http://tauri.localhost`, so a grant given during development does
   **not** carry over to the shipped app. Testing the mic in `npm run
   dev` tells you nothing about first-run behaviour.

The OS-level toggle still applies: Settings → Privacy & security →
Microphone → "Let desktop apps access your microphone". If that is off,
`getUserMedia()` rejects and the duck shows its teary-eyed `denied`
state, which is the intended fallback.

The mic is acquired on summon and released on dismiss, so the Windows
mic-in-use indicator only shows while the duck is actually on screen.
