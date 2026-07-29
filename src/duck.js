// The frontend is plain HTML/CSS/JS with no bundler, so bare module
// specifiers like "@tauri-apps/api/window" cannot be resolved by the
// webview. `withGlobalTauri: true` in tauri.conf.json exposes the same
// API on window.__TAURI__ instead.
const { getCurrentWindow } = window.__TAURI__.window;
const { listen } = window.__TAURI__.event;

// ---------------------------------------------------------------------
// Robo Duck state machine
//
//   idle    -- random ambient loop, no mic involvement
//   active  -- VAD detected sound
//   hmm     -- 5s of silence after active
//   idle    -- +5s more silence from hmm (10s total)
//   excited -- feed gesture (Ctrl+right-click), then back to idle
//   denied  -- mic permission denied; click duck or right-click tray to retry
//   hi      -- one-time greeting shown once per app launch
//
// No transcription, no recording, no storage: only a live volume level
// read from the mic to drive VAD. Audio never leaves the process.
// ---------------------------------------------------------------------

const SILENCE_TO_HMM_MS = 5000;
const HMM_TO_IDLE_MS = 5000;
const AUTO_HIDE_AFTER_FEED_MS = 10000;
const VAD_VOLUME_THRESHOLD = 0.05; // tune during Phase 2 (flagged as P1 in PRD)
const VAD_POLL_MS = 100;

const HINT_BUBBLE_MS = 4000;
const FEED_BUBBLE_MS = 2500;
const FAREWELL_BUBBLE_MS = 2000;
// Must match the bug-drop animation duration in style.css.
const BUG_DROP_MS = 700;

// --- Sprites -----------------------------------------------------------
// duck-animate.gif is the reference for the wave: 18 frames at 100ms.
// The GIF itself is not used - stepping the PNGs lets the wave play once
// on summon and stop, rather than looping forever with no way to end it.
const DUCK_IDLE_SRC = "duck.png";
const DUCK_LISTENING_SRC = "duck-listening.png";
const WAVE_FRAME_MS = 100;
const WAVE_FRAME_COUNT = 18;
const WAVE_DURATION_MS = WAVE_FRAME_MS * WAVE_FRAME_COUNT;

const GREETING_LINE = "hi, any bug encountered?";

const duckEl = document.getElementById("duck");
const duckArtEl = document.querySelector(".duck-art");
const bubbleEl = document.getElementById("bubble");
const bugEl = document.getElementById("bug");

const waveFrames = [];
for (let i = 1; i <= WAVE_FRAME_COUNT; i++) waveFrames.push(`duck-wave${i}.png`);

// Preload, so the first wave does not stutter while frames are fetched.
for (const src of [...waveFrames, DUCK_IDLE_SRC, DUCK_LISTENING_SRC]) {
  const preload = new Image();
  preload.src = src;
}
const appWindow = getCurrentWindow();

let state = "idle";
let silenceTimer = null;
let audioCtx = null;
let analyser = null;
let vadInterval = null;
let mediaStream = null;

let waveTimer = null;

function stopWave() {
  if (waveTimer) clearInterval(waveTimer);
  waveTimer = null;
}

function playWave() {
  stopWave();
  let frame = 0;
  duckArtEl.src = waveFrames[0];
  waveTimer = setInterval(() => {
    frame += 1;
    if (frame >= WAVE_FRAME_COUNT) {
      stopWave();
      applySprite();
      return;
    }
    duckArtEl.src = waveFrames[frame];
  }, WAVE_FRAME_MS);
}

function applySprite() {
  // The wave owns the sprite while it is running.
  if (waveTimer) return;
  duckArtEl.src = state === "active" ? DUCK_LISTENING_SRC : DUCK_IDLE_SRC;
}

function setState(next) {
  state = next;
  duckEl.dataset.state = next;
  if (next !== "hi") stopWave();
  applySprite();
}

function showBubble(text, durationMs) {
  bubbleEl.textContent = text;
  bubbleEl.classList.remove("hidden");
  if (durationMs) {
    setTimeout(() => hideBubble(), durationMs);
  }
}

function hideBubble() {
  bubbleEl.classList.add("hidden");
}

function clearSilenceTimer() {
  if (silenceTimer) {
    clearTimeout(silenceTimer);
    silenceTimer = null;
  }
}

// --- VAD-driven transitions -------------------------------------------

function onSoundDetected() {
  if (state === "denied" || state === "excited" || state === "hi") return;

  clearSilenceTimer();
  if (state !== "active") setState("active");

  // (Re)start the countdown to "hmm". Any new sound resets it.
  silenceTimer = setTimeout(onSilenceAfterActive, SILENCE_TO_HMM_MS);
}

function onSilenceAfterActive() {
  if (state !== "active") return;
  setState("hmm");
  playSoftHmm();

  // If silence continues for another SILENCE_TO_HMM_MS (10s total),
  // drop back to idle.
  silenceTimer = setTimeout(() => {
    if (state === "hmm") setState("idle");
  }, HMM_TO_IDLE_MS);
}

// Loaded once and cloned per playback, so a farewell quack landing on top
// of a still-playing excited one layers instead of cutting it off.
const quackClip = new Audio("quack.mp3");
quackClip.preload = "auto";

function playQuack(volume) {
  const clip = quackClip.cloneNode();
  clip.volume = volume;
  // The autoplay policy rejects playback with no recent user gesture. The
  // farewell quack fires on a timer, so treat a rejection as "stay quiet"
  // rather than letting it surface as an unhandled rejection.
  clip.play().catch(() => {});
}

function playSoftHmm() {
  // Placeholder: still needs its own soft "hmm" clip - the quack is the
  // wrong sound for a duck that is only thinking.
  console.log('[duck] "hmm~"');
}

function playExcitedQuack() {
  playQuack(1);
}

function playFarewellQuack() {
  // Same clip, softer: the duck is seeing you off, not celebrating.
  playQuack(0.6);
}

// --- Voice Activity Detection (volume-threshold only, no STT) ----------

async function startListening() {
  // Summoning an already-listening duck must not stack a second VAD loop.
  if (vadInterval) return true;

  try {
    mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (err) {
    // Permission denied or no mic available.
    setState("denied");
    return false;
  }

  audioCtx = new AudioContext();
  // The boot sequence runs with no prior user gesture, so the autoplay
  // policy starts the context suspended - the analyser would read pure
  // silence and VAD would never fire.
  if (audioCtx.state === "suspended") await audioCtx.resume();

  const source = audioCtx.createMediaStreamSource(mediaStream);
  analyser = audioCtx.createAnalyser();
  analyser.fftSize = 512;
  source.connect(analyser);

  const buffer = new Uint8Array(analyser.frequencyBinCount);

  vadInterval = setInterval(() => {
    analyser.getByteTimeDomainData(buffer);
    // Root-mean-square of the waveform, normalized to ~0-1.
    let sumSquares = 0;
    for (let i = 0; i < buffer.length; i++) {
      const normalized = (buffer[i] - 128) / 128;
      sumSquares += normalized * normalized;
    }
    const rms = Math.sqrt(sumSquares / buffer.length);

    if (rms > VAD_VOLUME_THRESHOLD) {
      onSoundDetected();
    }
  }, VAD_POLL_MS);

  return true;
}

function stopListening() {
  if (vadInterval) clearInterval(vadInterval);
  if (mediaStream) mediaStream.getTracks().forEach((t) => t.stop());
  if (audioCtx) audioCtx.close();
  vadInterval = null;
  mediaStream = null;
  audioCtx = null;

  // Drop any in-flight silence countdown, otherwise a duck hidden while
  // "active" would wake up mid-transition next time it is summoned.
  clearSilenceTimer();
  if (state !== "denied") setState("idle");
}

async function retryMicPermission() {
  if (state !== "denied") return;
  const granted = await startListening();
  if (granted) {
    // Play the greeting here too: a user who denied the mic on first
    // launch never reached the boot-time greeting, so this is their only
    // chance to see the feed-gesture hint.
    await playGreetingThenIdle();
  }
}

// --- Feed gesture: Ctrl + right-click anywhere above the duck ----------

document.addEventListener("contextmenu", (e) => {
  if (e.ctrlKey) {
    e.preventDefault();
    feed();
  }
});

function dropBug() {
  bugEl.classList.remove("dropping");
  // Force a reflow so the animation restarts when the duck is fed again
  // before the previous drop has finished.
  void bugEl.offsetWidth;
  bugEl.classList.add("dropping");
}

function feed() {
  clearSilenceTimer();
  dropBug();

  // The duck reacts when the bug actually lands, not the instant the
  // gesture fires - celebrating before catching it looks wrong.
  setTimeout(() => {
    setState("excited");
    playExcitedQuack();
    showBubble("good bug, thanks! till next bug", FEED_BUBBLE_MS);

    setTimeout(() => {
      if (state === "excited") setState("idle");
    }, FEED_BUBBLE_MS);
  }, BUG_DROP_MS);

  // Auto-hide 10s after the feed event, with a farewell line, unless the
  // user has re-summoned/interacted in a way that changes state away from
  // idle before then (kept simple for MVP: always fires unless fed again).
  setTimeout(async () => {
    playFarewellQuack();
    showBubble("call me back if u need me", FAREWELL_BUBBLE_MS);
    setTimeout(async () => {
      hideBubble();
      // Hiding from the frontend bypasses the backend's hide_duck(), so
      // release the mic here rather than waiting for a "duck-hidden".
      stopListening();
      await appWindow.hide();
    }, FAREWELL_BUBBLE_MS);
  }, AUTO_HIDE_AFTER_FEED_MS);
}

// --- Denied-state retry via clicking the duck directly ------------------

duckEl.addEventListener("click", () => {
  if (state === "denied") retryMicPermission();
});

// --- Retry triggered from tray right-click (see src-tauri/src/main.rs) --

listen("retry-mic-permission", () => {
  retryMicPermission();
});

// --- Greeting ------------------------------------------------------------
// Plays on every summon: the duck waves, quacks, then asks what you are
// stuck on. The feed hint is separate and only shown once per run.

let hintShown = false;

async function playGreetingThenIdle() {
  setState("hi");
  playWave();
  playQuack(0.85);

  await new Promise((r) => setTimeout(r, WAVE_DURATION_MS));

  // Drop back to idle before the dialogue rather than after it, so the VAD
  // can pick up speech while the bubble is still on screen - the duck is
  // here to listen, and talking over the user would defeat the point.
  setState("idle");
  showBubble(GREETING_LINE, HINT_BUBBLE_MS);

  if (!hintShown) {
    hintShown = true;
    setTimeout(() => {
      showBubble("ctrl + right-click to feed me a bug", HINT_BUBBLE_MS);
    }, HINT_BUBBLE_MS);
  }
}

// --- Summon / dismiss lifecycle -------------------------------------------
// The mic is opened when the duck is summoned, not at boot. The window
// starts hidden, so asking for permission at startup would put any prompt
// behind an invisible window - and an app holding the mic open from login
// while showing nothing is the kind of thing people uninstall.

async function onSummoned() {
  const granted = await startListening();
  if (!granted) return; // startListening() already set the "denied" state

  await playGreetingThenIdle();
}

listen("duck-shown", onSummoned);
listen("duck-hidden", () => stopListening());
