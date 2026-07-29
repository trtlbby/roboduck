# Robo Duck (MVP scaffold)

A silent listening companion for rubber duck debugging. Built with Tauri
(Rust backend + a plain HTML/CSS/JS frontend, no framework).

This is a working scaffold of the full state machine from the PRD. It has
**not been compiled/tested** in this environment (no Rust toolchain
available here) — you'll build and run it locally on Windows.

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
- Real art/animation frames (currently a 🦆 emoji + CSS transforms as a
  placeholder — swap `#duck` contents and `data-state` CSS in
  `src/style.css` once assets exist)
- Real audio (currently `console.log` placeholders in `src/duck.js` —
  swap in your own quack/hmm/farewell clips via `<audio>` or the Web
  Audio API)
- VAD sensitivity tuning (`VAD_VOLUME_THRESHOLD` in `src/duck.js` is a
  starting guess — needs tuning against a real mic)
- Draggable position memory across sessions (P1)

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
│   ├── style.css           # state-driven animation hooks (data-state)
│   └── duck.js             # state machine, VAD, feed gesture, boot flow
└── src-tauri/               # Rust backend
    ├── Cargo.toml
    ├── tauri.conf.json      # window + bundle config
    ├── build.rs
    ├── icons/               # placeholder icon (yellow circle) - replace
    └── src/main.rs          # tray icon + window show/hide/center logic
```

## Notes on mic permission (Windows)

Windows handles mic permission at the OS level for apps using WebView2.
The first `getUserMedia()` call in `duck.js` triggers the native
permission prompt automatically — no extra code needed. If the user
denies it, `duck.js` catches the rejection and switches to the `denied`
state.
